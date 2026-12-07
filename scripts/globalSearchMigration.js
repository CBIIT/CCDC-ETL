#!/usr/bin/env node
// Explicit, staged search-projection rollout. Importing this module never connects.
const fs = require("fs");
const crypto = require("crypto");
const { isDeepStrictEqual } = require("util");
const {
  DATASET_SEARCH_FIELDS, RESOURCE_SEARCH_FIELDS, projectDataset, projectResource,
} = require("../etl/load/globalSearchProjection");

const KEYS = ["dataset", "resource"];
const GENERATED_SETTINGS = new Set([
  "uuid", "version", "creation_date", "provided_name", "history_uuid",
  "verified_before_close", "resize",
]);
const unwrap = (result) => result.body;
const assert = (condition, message) => { if (!condition) throw new Error(message); };
const checkResponse = (body, operation) => {
  assert(body && !body.timed_out && (!body._shards || body._shards.failed === 0),
    `${operation}: incomplete search-engine response`);
  return body;
};
const fieldsFor = (key) => key === "dataset" ? DATASET_SEARCH_FIELDS : RESOURCE_SEARCH_FIELDS;
const safeIndex = (name) => typeof name === "string" && /^[a-z0-9][a-z0-9_.-]*$/.test(name);
const saveManifest = (file, manifest, exclusive = false) => {
  if (exclusive) {
    fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  } else {
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(temporary, file);
  }
};
const readManifest = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

async function resolveAliases(client, aliases) {
  assert(KEYS.every((key) => safeIndex(aliases[key])) && aliases.dataset !== aliases.resource,
    "Provide distinct, concrete dataset/resource alias names");
  const records = unwrap(await client.indices.getAlias({ name: KEYS.map((key) => aliases[key]).join(",") }));
  const resolved = {};
  for (const key of KEYS) {
    const matches = Object.entries(records).filter(([, record]) => record.aliases && record.aliases[aliases[key]]);
    assert(matches.length === 1, `${aliases[key]} must resolve to exactly one physical index`);
    const [index, record] = matches[0];
    const aliasOptions = record.aliases[aliases[key]];
    assert(safeIndex(index) && index !== aliases[key], "Expected a concrete aliased source index");
    assert(!["filter", "routing", "index_routing", "search_routing"].some((name) => aliasOptions[name] !== undefined),
      `${aliases[key]} must be an unfiltered, unrouted alias`);
    resolved[key] = { alias: aliases[key], index, aliasOptions };
  }
  assert(resolved.dataset.index !== resolved.resource.index, "Dataset and Resource must use distinct indices");
  return resolved;
}

async function inspect(client, aliases) {
  const cluster = unwrap(await client.info());
  const resolved = await resolveAliases(client, aliases);
  for (const key of KEYS) {
    const source = resolved[key];
    const metadata = unwrap(await client.indices.get({ index: source.index }))[source.index];
    const count = checkResponse(unwrap(await client.count({ index: source.index })), "inspect count").count;
    source.uuid = metadata.settings.index.uuid;
    source.count = count;
  }
  return { cluster_uuid: cluster.cluster_uuid, sources: resolved };
}

async function* scan(client, index) {
  let scrollId;
  try {
    let page = checkResponse(unwrap(await client.search({ index, scroll: "2m", body: {
      size: 250, sort: ["_doc"], stored_fields: ["_routing"], _source: true,
    } })), "scan");
    while (true) {
      scrollId = page._scroll_id || scrollId;
      const hits = page.hits.hits;
      if (hits.length === 0) break;
      for (const hit of hits) {
        assert(hit._source && typeof hit._source === "object", `Missing _source for ${hit._id}`);
        assert(!(hit._routing || (hit.fields && hit.fields._routing)), "Custom document routing requires a separate migration");
        yield hit;
      }
      assert(scrollId, "Missing scroll ID");
      page = checkResponse(unwrap(await client.scroll({ scroll_id: scrollId, scroll: "2m" })), "scroll");
    }
  } finally {
    if (scrollId) await client.clearScroll({ scroll_id: scrollId });
  }
}

async function resourceLookup(client, source) {
  const lookup = new Map();
  for await (const hit of scan(client, source)) {
    const id = hit._source.data_resource_id;
    assert(id && !lookup.has(id), `Missing or duplicate provider ID in ${source}`);
    lookup.set(id, hit._source);
  }
  return lookup;
}

function projectedDocument(key, original, providers) {
  if (key === "resource") return { ...original, ...projectResource(original) };
  const provider = providers.get(original.data_resource_id);
  assert(provider && typeof provider.resource_name === "string" && provider.resource_name.trim(),
    `Cannot resolve full provider name for Dataset provider ${original.data_resource_id}`);
  return { ...original, ...projectDataset(original, provider) };
}

async function assertCluster(client, manifest) {
  assert(manifest.version === 1 && typeof manifest.id === "string" && manifest.sources && manifest.targets,
    "Invalid migration manifest");
  for (const key of KEYS) {
    assert(manifest.sources[key] && safeIndex(manifest.sources[key].index) && safeIndex(manifest.sources[key].alias)
      && safeIndex(manifest.targets[key]) && manifest.targets[key] !== manifest.sources[key].index,
    "Invalid manifest indices");
  }
  const names = KEYS.flatMap((key) => [manifest.sources[key].index, manifest.sources[key].alias, manifest.targets[key]]);
  assert(new Set(names).size === names.length, "Manifest names must be distinct");
  const cluster = unwrap(await client.info());
  assert(cluster.cluster_uuid === manifest.cluster_uuid, "Manifest belongs to a different search cluster");
  for (const key of KEYS) {
    const source = manifest.sources[key];
    const metadata = unwrap(await client.indices.get({ index: source.index }))[source.index];
    assert(metadata.settings.index.uuid === source.uuid, `Original ${key} index was replaced`);
  }
}

async function assertAliasState(client, manifest, target) {
  const aliases = Object.fromEntries(KEYS.map((key) => [key, manifest.sources[key].alias]));
  const current = await resolveAliases(client, aliases);
  for (const key of KEYS) {
    const expected = target ? manifest.targets[key] : manifest.sources[key].index;
    assert(current[key].index === expected
      && isDeepStrictEqual(current[key].aliasOptions, manifest.sources[key].aliasOptions),
    `${key} alias changed; refusing cutover/rollback`);
  }
}

async function stage(client, { aliases, manifestPath }) {
  assert(manifestPath, "Stage requires a new manifestPath to track all staged indices");
  const resolved = await resolveAliases(client, aliases);
  checkResponse(unwrap(await client.indices.refresh({ index: KEYS.map((key) => resolved[key].index).join(",") })), "source refresh");
  const snapshot = await inspect(client, aliases);
  const id = `${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
  const manifest = { version: 1, id, ...snapshot, targets: {}, state: "staging" };
  for (const key of KEYS) manifest.targets[key] = `${manifest.sources[key].alias}_gs_${id}`;
  saveManifest(manifestPath, manifest, true);
  try {
    const providers = await resourceLookup(client, manifest.sources.resource.index);
    for (const key of KEYS) {
      const source = manifest.sources[key];
      const original = unwrap(await client.indices.get({ index: source.index }))[source.index];
      const settings = Object.fromEntries(Object.entries(original.settings.index)
        .filter(([name]) => !GENERATED_SETTINGS.has(name)));
      const mappings = JSON.parse(JSON.stringify(original.mappings));
      mappings.properties = mappings.properties || {};
      for (const field of fieldsFor(key)) {
        mappings.properties[field] = { type: "text", analyzer: "standard" };
      }
      mappings._meta = { ...mappings._meta, global_search_migration: id };
      const created = unwrap(await client.indices.create({ index: manifest.targets[key], body: { settings, mappings } }));
      assert(created.acknowledged, `Creation of ${key} target was not acknowledged`);
      let batch = [];
      const flush = async () => {
        if (batch.length === 0) return;
        const response = unwrap(await client.bulk({ body: batch }));
        assert(response && !response.errors && response.items && response.items.every((item) => {
          const result = item.create;
          return result && result.status >= 200 && result.status < 300 && (!result._shards || result._shards.failed === 0);
        }), `Bulk failure staging ${key}; aliases were not changed`);
        batch = [];
      };
      for await (const hit of scan(client, source.index)) {
        batch.push({ create: { _index: manifest.targets[key], _id: hit._id } }, projectedDocument(key, hit._source, providers));
        if (batch.length >= 500) await flush();
      }
      await flush();
    }
    checkResponse(unwrap(await client.indices.refresh({ index: Object.values(manifest.targets).join(",") })), "refresh");
    await validate(client, manifest);
    manifest.state = "validated";
    saveManifest(manifestPath, manifest);
    return manifest;
  } catch (error) {
    manifest.state = "failed";
    manifest.error = error.message;
    saveManifest(manifestPath, manifest);
    throw error;
  }
}

async function validate(client, manifest) {
  await assertCluster(client, manifest);
  checkResponse(unwrap(await client.indices.refresh({
    index: [...KEYS.map((key) => manifest.sources[key].index), ...Object.values(manifest.targets)].join(","),
  })), "validation refresh");
  const providers = await resourceLookup(client, manifest.sources.resource.index);
  for (const key of KEYS) {
    const metadata = unwrap(await client.indices.get({ index: manifest.targets[key] }))[manifest.targets[key]];
    assert(metadata.mappings._meta && metadata.mappings._meta.global_search_migration === manifest.id,
      `${key} target was not created by this migration`);
    for (const field of fieldsFor(key)) {
      assert(isDeepStrictEqual(metadata.mappings.properties[field], { type: "text", analyzer: "standard" }),
        `Incorrect mapping for ${field}`);
    }
    const sourceCount = checkResponse(unwrap(await client.count({ index: manifest.sources[key].index })), "source count").count;
    const targetCount = checkResponse(unwrap(await client.count({ index: manifest.targets[key] })), "target count").count;
    assert(sourceCount === manifest.sources[key].count && sourceCount === targetCount, `${key} document count changed`);
    let checked = 0;
    let batch = [];
    const flush = async () => {
      if (!batch.length) return;
      const response = unwrap(await client.mget({ index: manifest.targets[key], body: { ids: batch.map((hit) => hit._id) } }));
      assert(response.docs && response.docs.length === batch.length, `${key} validation returned incomplete documents`);
      response.docs.forEach((doc, i) => {
        assert(doc.found && !doc.error && doc._id === batch[i]._id
          && isDeepStrictEqual(doc._source, projectedDocument(key, batch[i]._source, providers)),
        `${key} source/projection differs for ${batch[i]._id}`);
      });
      checked += batch.length;
      batch = [];
    };
    for await (const hit of scan(client, manifest.sources[key].index)) {
      batch.push(hit);
      if (batch.length === 250) await flush();
    }
    await flush();
    assert(checked === sourceCount, `${key} source changed during validation`);
  }
  return { valid: true, counts: Object.fromEntries(KEYS.map((key) => [key, manifest.sources[key].count])) };
}

async function switchAliases(client, manifest, reverse) {
  await assertCluster(client, manifest);
  await assertAliasState(client, manifest, reverse);
  const actions = KEYS.flatMap((key) => {
    const source = manifest.sources[key];
    return [
      { remove: { index: reverse ? manifest.targets[key] : source.index, alias: source.alias, must_exist: true } },
      { add: { index: reverse ? source.index : manifest.targets[key], alias: source.alias, ...source.aliasOptions } },
    ];
  });
  const result = unwrap(await client.indices.updateAliases({ body: { actions } }));
  assert(result.acknowledged, "Alias update was not acknowledged; inspect actual alias state before retrying");
  await assertAliasState(client, manifest, !reverse);
  return { acknowledged: true };
}

async function cutover(client, manifest) {
  assert(manifest.state === "validated", "Stage must complete validation before cutover");
  await validate(client, manifest);
  return switchAliases(client, manifest, false);
}
async function rollback(client, manifest) {
  return switchAliases(client, manifest, true);
}

async function main(argv = process.argv.slice(2)) {
  const action = argv[0] || "inspect";
  assert(["inspect", "stage", "validate", "cutover", "rollback"].includes(action), "Unknown migration action");
  const manifestFlag = argv.indexOf("--manifest");
  const manifestPath = manifestFlag >= 0 ? argv[manifestFlag + 1] : undefined;
  assert(argv.slice(1).every((value, i) => i === manifestFlag - 1 || i === manifestFlag), "Unknown migration argument");
  if (action !== "inspect") assert(manifestPath && !manifestPath.startsWith("--"), "Use --manifest <path>");
  const config = require("../config");
  const { Client } = require("@elastic/elasticsearch");
  const client = new Client({ node: config.elasticsearch.host, requestTimeout: config.elasticsearch.requestTimeout });
  try {
    const aliases = { dataset: config.indexDS.alias, resource: config.indexDR.alias };
    let result;
    if (action === "inspect") result = await inspect(client, aliases);
    else if (action === "stage") result = await stage(client, { aliases, manifestPath });
    else {
      const manifest = readManifest(manifestPath);
      result = await ({ validate, cutover, rollback })[action](client, manifest);
      if (action !== "validate") {
        manifest.state = action === "cutover" ? "active" : "rolled_back";
        saveManifest(manifestPath, manifest);
      }
    }
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } finally {
    await client.close();
  }
}

module.exports = { inspect, stage, validate, cutover, rollback, readManifest, main };
if (require.main === module) main().catch((error) => { console.error(error.message); process.exitCode = 1; });
