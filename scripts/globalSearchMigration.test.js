import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import migration from "./globalSearchMigration";

const temporaryDirectories = [];
afterEach(() => temporaryDirectories.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));
const manifestPath = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdc-search-migration-"));
  temporaryDirectories.push(dir);
  return path.join(dir, "manifest.json");
};

function fixture() {
  const aliases = { dataset: "datasets", resource: "dataresources" };
  const documents = {
    datasets_old: { ds1: { dataset_id: "R-one", dataset_name: "Basal study", data_resource_id: "R", case_id: 10,
      case_disease_diagnosis: [{ k: "Basal cell carcinoma", s: ["BCC"], v: 10 }] } },
    dataresources_old: { R: { data_resource_id: "R", resource_name: "Research Provider", description: "Clinical repository" } },
  };
  const metadata = {};
  for (const [i, key] of Object.keys(documents).entries()) metadata[key] = {
    settings: { index: { uuid: `source-${i}`, creation_date: "1", version: { created: "7" }, number_of_shards: "1", analysis: { analyzer: { legacy: { tokenizer: "keyword" } } } } },
    mappings: { properties: { dataset_name: { type: "text", analyzer: "legacy" } } },
    aliases: { [i === 0 ? aliases.dataset : aliases.resource]: {} },
  };
  const scrolls = new Map();
  const wrap = (body) => ({ body });
  const shards = { total: 1, successful: 1, failed: 0 };
  const client = {
    info: vi.fn(async () => wrap({ cluster_uuid: "fixture-cluster" })),
    count: vi.fn(async ({ index }) => wrap({ count: Object.keys(documents[index]).length, _shards: shards })),
    search: vi.fn(async ({ index }) => {
      const id = `scroll-${scrolls.size}`;
      scrolls.set(id, true);
      return wrap({ _scroll_id: id, _shards: shards, hits: { hits: Object.entries(documents[index]).map(([_id, _source]) => ({ _id, _source })) } });
    }),
    scroll: vi.fn(async ({ scroll_id }) => wrap({ _scroll_id: scroll_id, _shards: shards, hits: { hits: [] } })),
    clearScroll: vi.fn(async () => wrap({ succeeded: true })),
    bulk: vi.fn(async ({ body }) => {
      const items = [];
      for (let i = 0; i < body.length; i += 2) {
        const { _index, _id } = body[i].create;
        documents[_index][_id] = JSON.parse(JSON.stringify(body[i + 1]));
        items.push({ create: { status: 201, _shards: shards } });
      }
      return wrap({ errors: false, items });
    }),
    mget: vi.fn(async ({ index, body }) => wrap({ docs: body.ids.map((_id) => ({ _id, found: !!documents[index][_id], _source: documents[index][_id] })) })),
    indices: {
      getAlias: vi.fn(async () => wrap(Object.fromEntries(Object.entries(metadata).filter(([, value]) => Object.keys(value.aliases).length).map(([key, value]) => [key, { aliases: value.aliases }])))),
      get: vi.fn(async ({ index }) => {
        if (!metadata[index]) throw new Error(`Missing index ${index}`);
        return wrap({ [index]: JSON.parse(JSON.stringify(metadata[index])) });
      }),
      create: vi.fn(async ({ index, body }) => {
        if (metadata[index]) throw new Error("Already exists");
        metadata[index] = { settings: { index: { ...body.settings, uuid: index } }, mappings: body.mappings, aliases: {} };
        documents[index] = {};
        return wrap({ acknowledged: true });
      }),
      refresh: vi.fn(async () => wrap({ _shards: shards })),
      updateAliases: vi.fn(async ({ body }) => {
        for (const action of body.actions) {
          if (action.remove) delete metadata[action.remove.index].aliases[action.remove.alias];
          if (action.add) {
            const { index, alias, ...options } = action.add;
            metadata[index].aliases[alias] = options;
          }
        }
        return wrap({ acknowledged: true });
      }),
    },
  };
  return { aliases, documents, metadata, client };
}

describe("global search staged migration", () => {
  it("inspects without modifying the engine", async () => {
    const { client, aliases } = fixture();
    const result = await migration.inspect(client, aliases);
    expect(result.sources.dataset.count).toBe(1);
    expect(client.indices.create).not.toHaveBeenCalled();
    expect(client.bulk).not.toHaveBeenCalled();
    expect(client.indices.updateAliases).not.toHaveBeenCalled();
  });

  it("stages preserved source + projections, then explicitly cuts over and rolls back the pair", async () => {
    const { client, aliases, documents, metadata } = fixture();
    const file = manifestPath();
    const original = JSON.parse(JSON.stringify(documents));
    const manifest = await migration.stage(client, { aliases, manifestPath: file });
    expect(manifest.state).toBe("validated");
    expect(migration.readManifest(file).state).toBe("validated");
    expect(client.indices.updateAliases).not.toHaveBeenCalled();
    const ds = documents[manifest.targets.dataset].ds1;
    expect(ds.case_id).toBe(10);
    expect(ds.case_disease_diagnosis).toEqual(original.datasets_old.ds1.case_disease_diagnosis);
    expect(ds.case_disease_diagnosis_gs).toEqual(["Basal cell carcinoma"]);
    expect(ds.case_disease_diagnosis_gs).not.toContain("BCC");
    expect(ds.data_resource_name_gs).toContain("Research Provider");
    expect(metadata[manifest.targets.dataset].settings.index.analysis).toEqual(metadata.datasets_old.settings.index.analysis);
    expect(documents.datasets_old).toEqual(original.datasets_old);
    await migration.cutover(client, manifest);
    expect(client.indices.updateAliases).toHaveBeenCalledTimes(1);
    expect(client.indices.updateAliases.mock.calls[0][0].body.actions).toHaveLength(4);
    expect(metadata[manifest.targets.dataset].aliases).toHaveProperty("datasets");
    await migration.rollback(client, manifest);
    expect(metadata.datasets_old.aliases).toHaveProperty("datasets");
    expect(metadata.dataresources_old.aliases).toHaveProperty("dataresources");
    expect(documents[manifest.targets.dataset]).toBeDefined();
  });

  it("refuses to overwrite an existing manifest before any index creation", async () => {
    const { client, aliases } = fixture();
    const file = manifestPath();
    fs.writeFileSync(file, "existing");
    await expect(migration.stage(client, { aliases, manifestPath: file })).rejects.toThrow();
    expect(client.indices.create).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, "utf8")).toBe("existing");
  });

  it("retains source aliases on partial bulk failure and records failed targets", async () => {
    const { client, aliases, metadata } = fixture();
    client.bulk.mockResolvedValueOnce({ body: { errors: true, items: [{ create: { status: 429 } }] } });
    const file = manifestPath();
    await expect(migration.stage(client, { aliases, manifestPath: file })).rejects.toThrow("Bulk failure");
    expect(migration.readManifest(file).state).toBe("failed");
    expect(metadata.datasets_old.aliases).toHaveProperty("datasets");
    expect(client.indices.updateAliases).not.toHaveBeenCalled();
  });

  it("revalidates content immediately before cutover and rejects changed source even at equal counts", async () => {
    const { client, aliases, documents } = fixture();
    const manifest = await migration.stage(client, { aliases, manifestPath: manifestPath() });
    documents.datasets_old.ds1.dataset_name = "A changed dataset";
    await expect(migration.cutover(client, manifest)).rejects.toThrow("source/projection differs");
    expect(client.indices.updateAliases).not.toHaveBeenCalled();
  });

  it("rejects corrupted projections and wrong clusters", async () => {
    const { client, aliases, documents } = fixture();
    const manifest = await migration.stage(client, { aliases, manifestPath: manifestPath() });
    documents[manifest.targets.dataset].ds1.dataset_name_gs = ["wrong"];
    await expect(migration.validate(client, manifest)).rejects.toThrow("source/projection differs");
    client.info.mockResolvedValueOnce({ body: { cluster_uuid: "another-cluster" } });
    await expect(migration.cutover(client, manifest)).rejects.toThrow("different search cluster");
    expect(client.indices.updateAliases).not.toHaveBeenCalled();
  });

  it("rejects a staged projection that still contains an old search synonym", async () => {
    const { client, aliases, documents } = fixture();
    const manifest = await migration.stage(client, { aliases, manifestPath: manifestPath() });
    documents[manifest.targets.dataset].ds1.case_disease_diagnosis_gs.push("BCC");
    await expect(migration.cutover(client, manifest)).rejects.toThrow("source/projection differs");
    expect(client.indices.updateAliases).not.toHaveBeenCalled();
  });

  it("refuses cutover if an alias changed externally", async () => {
    const { client, aliases, metadata } = fixture();
    const manifest = await migration.stage(client, { aliases, manifestPath: manifestPath() });
    metadata.some_other_dataset = { ...metadata.datasets_old, aliases: { datasets: {} } };
    metadata.datasets_old.aliases = {};
    await expect(migration.cutover(client, manifest)).rejects.toThrow("alias changed");
    expect(client.indices.updateAliases).not.toHaveBeenCalled();
  });

  it("fails closed on shard failures and missing provider display names", async () => {
    const { client, aliases, documents } = fixture();
    client.count.mockResolvedValueOnce({ body: { count: 1, _shards: { failed: 1 } } });
    await expect(migration.inspect(client, aliases)).rejects.toThrow("incomplete");
    delete documents.dataresources_old.R.resource_name;
    await expect(migration.stage(client, { aliases, manifestPath: manifestPath() })).rejects.toThrow("full provider name");
    expect(client.indices.updateAliases).not.toHaveBeenCalled();
  });
});
