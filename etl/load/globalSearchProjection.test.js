import { describe, expect, it } from "vitest";
import projection from "./globalSearchProjection";
import indices from "../buildIndex/indices.config";

const { DATASET_SEARCH_FIELDS, RESOURCE_SEARCH_FIELDS, projectDataset, projectResource } = projection;

const freeze = (value) => {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
};

describe("global search projections", () => {
  it("preserves original card fields while projecting labels, provider names and non-core values without synonyms", () => {
    const dataset = freeze({
      dataset_id: "CEDCD-study-1",
      dataset_name: "Basal cell study",
      desc: "A clinical dataset",
      data_resource_id: "CEDCD",
      data_resource_name: "CEDCD",
      case_id: 376,
      case_disease_diagnosis: [
        { k: "basal cell carcinoma", n: "Basal cell carcinoma", s: ["Basal Cell Cancer", "Basal Cell Cancer"], v: 376 },
      ],
      case_sex: [{ k: "Male", n: "Male", v: 207 }, { k: "Female", v: 169 }],
      case_age_at_diagnosis: [{ k: "39-87 years", v: -1 }],
      projects: [{ p_k: "Project Cancer", p_v: [{ k: "Sarcoma", n: "Sarcoma", v: 50 }] }],
      additional: [{ attr_name: "Clinical Trial Identifier", attr_set: [{ k: "NCT01234567", v: 1 }] }],
    });
    const resource = freeze({ id: "CEDCD", resource_name: "Cancer Epidemiology Descriptive Cohort Database" });

    const fields = projectDataset(dataset, resource);

    expect(fields.data_resource_name_gs).toEqual(["CEDCD", "Cancer Epidemiology Descriptive Cohort Database"]);
    expect(fields.case_disease_diagnosis_gs).toEqual(["basal cell carcinoma", "Basal cell carcinoma"]);
    expect(fields.case_sex_gs).toEqual(["Male", "Female"]);
    expect(fields.case_age_at_diagnosis_gs).toEqual(["39-87 years"]);
    expect(fields.projects_gs).toEqual(["Project Cancer", "Sarcoma"]);
    expect(fields.additional_gs).toEqual(["Clinical Trial Identifier", "NCT01234567"]);
    expect(Object.values(fields).flat()).not.toContain("376");
    expect(dataset.case_disease_diagnosis[0].v).toBe(376);
    expect(dataset.case_disease_diagnosis[0].s).toEqual(["Basal Cell Cancer", "Basal Cell Cancer"]);
    expect(dataset).not.toHaveProperty("dataset_name_gs");
  });

  it("accepts both the actual loader's clinical names and legacy indexed aliases", () => {
    const fields = projectDataset({
      donor_disease: [{ k: "Leukemia" }],
      donor_disease_diagnosis: [{ k: "Lymphoma", s: "Lymphatic Cancer" }],
      project_anatomic_site_studied: [{ k: "Brain" }],
      project_anatomic_site: [{ k: "CNS" }],
    });

    expect(fields.donor_disease_diagnosis_gs).toEqual(["Lymphoma", "Leukemia"]);
    expect(fields.project_anatomic_site_gs).toEqual(["CNS", "Brain"]);
  });

  it("keeps phrase values separate and never invents a phrase across clinical entries", () => {
    const fields = projectDataset({
      case_disease_diagnosis: [{ k: "Basal cell" }, { k: "Carcinoma" }],
      case_race: [{ k: "Black or African American", v: 119 }],
    });

    expect(fields.case_disease_diagnosis_gs).toEqual(["Basal cell", "Carcinoma"]);
    expect(fields.case_race_gs).toEqual(["Black or African American"]);
  });

  it("excludes synonym-only phrases across clinical, project and non-core projections without changing source synonyms", () => {
    const dataset = freeze({
      case_tumor_site: [{ k: "Larynx", n: "Larynx", s: ["Head and Neck, Larynx"] }],
      projects: [{ p_k: "Project One", p_v: [{ k: "Thyroid", s: ["Head and Neck, Thyroid"] }] }],
      additional: [{ attr_name: "Site", attr_set: [{ n: "Salivary gland", s: ["Head and Neck, Salivary Glands"] }] }],
    });
    const fields = projectDataset(dataset);
    expect(fields.case_tumor_site_gs).toEqual(["Larynx"]);
    expect(fields.projects_gs).toEqual(["Project One", "Thyroid"]);
    expect(fields.additional_gs).toEqual(["Site", "Salivary gland"]);
    expect(JSON.stringify(fields)).not.toContain("Head and Neck");
    expect(dataset.case_tumor_site[0].s).toEqual(["Head and Neck, Larynx"]);

    const literal = projectDataset({ case_tumor_site: [{ k: "Head and Neck", s: ["H&N"] }] });
    expect(literal.case_tumor_site_gs).toEqual(["Head and Neck"]);
  });

  it("omits absent labels without serializing objects or counts as searchable clinical terms", () => {
    const fields = projectDataset({
      dataset_name: "   ", desc: null,
      case_age: [null, { k: 0 }, { n: 15 }, { k: " Unknown " }, { k: "Unknown", v: 100 }, { k: NaN }],
      sample_is_normal: [{ k: false }],
    });

    expect(fields.case_age_gs).toEqual(["0", "15", "Unknown"]);
    expect(fields.sample_is_normal_gs).toEqual(["false"]);
    expect(fields.description_gs).toEqual([]);
    expect(fields.dataset_name_gs).toEqual([]);
    expect(Object.values(fields).flat()).not.toEqual(expect.arrayContaining(["undefined", "null", "[object Object]", "100", "NaN"]));
    expect(Object.keys(fields)).toEqual([...DATASET_SEARCH_FIELDS]);
  });

  it("supports indexed provider records during Dataset backfill", () => {
    const fields = projectDataset(
      { data_resource_id: "R1", data_resource_name: "R1" },
      { data_resource_id: "R1", resource_name: "Provider One" },
    );
    expect(fields.data_resource_name_gs).toEqual(["R1", "Provider One"]);
  });

  it("projects Resource metadata without replacing its keyword/card source or adding contacts", () => {
    const resource = freeze({
      data_resource_id: "R1", resource_name: " Provider One ",
      description: " Clinical and genomic data ", resource_type: "Repository",
      data_content_type: ["Clinical", "Genomics/Omics"],
      resource_uri: "https://example.org", datasets_total: 12, poc_email: "private@example.org",
    });
    expect(projectResource(resource)).toEqual({
      data_resource_id_gs: ["R1"], resource_name_gs: ["Provider One"],
      description_gs: ["Clinical and genomic data"], resource_type_gs: ["Repository"],
      data_content_type_gs: ["Clinical", "Genomics/Omics"],
    });
    expect(resource.resource_name).toBe(" Provider One ");
    expect(projectResource({ id: "R2" }).data_resource_id_gs).toEqual(["R2"]);
    expect(Object.keys(projectResource({}))).toEqual([...RESOURCE_SEARCH_FIELDS]);
  });

  it("explicitly maps every projection as standard analyzed text while preserving existing browse mappings", () => {
    for (const [config, fields] of [
      [indices.datasetsIndexConfig, DATASET_SEARCH_FIELDS],
      [indices.dataresourcesIndexConfig, RESOURCE_SEARCH_FIELDS],
    ]) {
      for (const field of fields) {
        expect(config.mappings.properties[field]).toEqual({ type: "text", analyzer: "standard" });
      }
    }
    expect(indices.dataresourcesIndexConfig.mappings.properties.resource_name.type).toBe("keyword");
    expect(indices.datasetsIndexConfig.mappings.properties.case_disease_diagnosis.type).toBe("nested");
    expect(indices.datasetsIndexConfig.mappings.properties.dataset_name.fields.raw.type).toBe("keyword");
  });
});
