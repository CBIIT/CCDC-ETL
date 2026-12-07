// Explicit fixture-only integration: CCDC_TEST_ES_URL=http://127.0.0.1:19235 node test/globalSearchMigration.integration.js
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {Client} = require("@elastic/elasticsearch");
const migration = require("../scripts/globalSearchMigration");
const {datasetsIndexConfig, dataresourcesIndexConfig} = require("../etl/buildIndex/indices.config");

async function main() {
  assert(process.env.CCDC_TEST_ES_URL, "Set CCDC_TEST_ES_URL to an isolated Elasticsearch 7 test instance.");
  const client = new Client({node: process.env.CCDC_TEST_ES_URL});
  const prefix = `ccdc-gs-migration-fixture-${Date.now()}-${process.pid}`;
  const aliases = {dataset: `${prefix}-datasets`, resource: `${prefix}-resources`};
  const sources = {dataset: `${aliases.dataset}-old`, resource: `${aliases.resource}-old`};
  const indices = Object.values(sources);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ccdc-gs-migration-fixture-"));
  const resource = {data_resource_id: "provider", resource_name: "Full Cancer Provider Name", description: "Cancer research", resource_type: "Repository", data_content_type: "Clinical"};
  const dataset = {dataset_id: "DS-1", dataset_name: "Original Dataset", data_resource_id: "provider", data_resource_name: "provider", desc: "Original description", case_id: 376,
    case_disease_diagnosis: [{k: "Basal cell carcinoma", n: "Basal cell carcinoma", s: ["BCC syndrome"], v: 376}]};
  try {
    for (const [key, definition] of [["dataset", datasetsIndexConfig], ["resource", dataresourcesIndexConfig]]) {
      const body = JSON.parse(JSON.stringify(definition));
      for (const field of Object.keys(body.mappings.properties)) if (field.endsWith("_gs")) delete body.mappings.properties[field];
      body.settings.number_of_replicas = 0;
      body.aliases = {[aliases[key]]: {}};
      await client.indices.create({index: sources[key], body});
    }
    await client.index({index: sources.dataset, id: "dataset-physical-id", body: dataset, refresh: "wait_for"});
    await client.index({index: sources.resource, id: "resource-physical-id", body: resource, refresh: "wait_for"});
    const manifest = await migration.stage(client, {aliases, manifestPath: path.join(directory, "manifest.json")});
    indices.push(...Object.values(manifest.targets));
    assert.equal(manifest.state, "validated");
    const resolve = async () => (await migration.inspect(client, aliases)).sources;
    assert.equal((await resolve()).dataset.index, sources.dataset, "staging must preserve the live aliases");
    assert.deepEqual(await migration.validate(client, manifest), {valid: true, counts: {dataset: 1, resource: 1}});
    const target = (await client.get({index: manifest.targets.dataset, id: "dataset-physical-id"})).body._source;
    for (const [field, value] of Object.entries(dataset)) assert.deepEqual(target[field], value);
    assert(target.data_resource_name_gs.includes(resource.resource_name), "backfill must resolve full provider names");
    assert(!target.case_disease_diagnosis_gs.includes("BCC syndrome"), "global search must exclude source synonyms");
    assert.deepEqual(target.case_disease_diagnosis[0].s, ["BCC syndrome"], "legacy source synonyms must be preserved");
    for (const [field, query, expected] of [["case_disease_diagnosis_gs", "Basal cell carcinoma", 1], ["case_disease_diagnosis_gs", "BCC syndrome", 0], ["case_disease_diagnosis_gs", "Basal cell carc", 0], ["data_resource_name_gs", "Full Cancer Provider", 1]]) {
      assert.equal((await client.count({index: manifest.targets.dataset, body: {query: {match_phrase: {[field]: {query, slop: 0}}}}})).body.count, expected);
    }
    await client.update({index: manifest.targets.dataset, id: "dataset-physical-id", body: {doc: {desc: "Tampered"}}, refresh: "wait_for"});
    await assert.rejects(migration.cutover(client, manifest), /source\/projection differs/);
    assert.equal((await resolve()).dataset.index, sources.dataset, "invalid staging must never switch aliases");
    await client.index({index: manifest.targets.dataset, id: "dataset-physical-id", body: target, refresh: "wait_for"});
    await migration.cutover(client, manifest);
    const active = await resolve();
    assert.equal(active.dataset.index, manifest.targets.dataset);
    assert.equal(active.resource.index, manifest.targets.resource);
    assert.equal((await client.get({index: aliases.dataset, id: "dataset-physical-id"})).body._source.case_id, 376);
    await migration.rollback(client, manifest);
    const restored = await resolve();
    assert.equal(restored.dataset.index, sources.dataset);
    assert.equal(restored.resource.index, sources.resource);
    assert.deepEqual((await client.get({index: aliases.dataset, id: "dataset-physical-id"})).body._source, dataset);
    for (const index of indices) assert.equal((await client.indices.exists({index})).body, true, "rollback must retain both generations");
    process.stdout.write("PASS: real ES legacy-source backfill, provider join, mappings/analyzers, source and ID preservation, validation failure blocks cutover, atomic paired cutover and rollback.\n");
  } finally {
    // The exact fixture prefix is exclusively owned by this test, including failed stage targets.
    await client.indices.delete({index: `${prefix}*`}, {ignore: [404]});
    await client.close();
    fs.rmSync(directory, {recursive: true, force: true});
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
