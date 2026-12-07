// Search projections are separate from the structured fields used by catalog cards.
const CLINICAL_FIELDS = Object.freeze([
  "case_age", "case_age_at_diagnosis", "case_age_at_trial",
  "case_disease_diagnosis", "case_ethnicity", "case_gender", "case_proband",
  "case_race", "case_sex", "case_sex_at_birth", "case_treatment_administered",
  "case_treatment_outcome", "case_tumor_site", "donor_age",
  "donor_disease_diagnosis", "donor_sex", "project_anatomic_site",
  "project_cancer_studied", "sample_analyte_type", "sample_anatomic_site",
  "sample_assay_method", "sample_composition_type", "sample_repository_name",
  "sample_is_cell_line", "sample_is_normal", "sample_is_xenograft",
]);

const DATASET_SEARCH_FIELDS = Object.freeze([
  "dataset_id_gs", "dataset_name_gs", "description_gs", "data_resource_name_gs",
  "primary_dataset_scope_gs", "published_in_gs", "program_name_gs", "project_name_gs",
  ...CLINICAL_FIELDS.map((field) => `${field}_gs`), "projects_gs", "additional_gs",
]);

const RESOURCE_SEARCH_FIELDS = Object.freeze([
  "data_resource_id_gs", "resource_name_gs", "description_gs", "resource_type_gs",
  "data_content_type_gs",
]);

const strings = (values) => {
  const result = [];
  const collect = (value) => {
    if (Array.isArray(value)) {
      value.forEach(collect);
    } else if (typeof value === "string") {
      if (value.trim()) result.push(value.trim());
    } else if (typeof value === "number" && Number.isFinite(value)) {
      result.push(String(value));
    } else if (typeof value === "boolean") {
      result.push(String(value));
    }
  };
  collect(values);
  return [...new Set(result)];
};

// Global search uses original labels only. Synonyms (.s) remain in the source
// for legacy catalog search, and counts (.v) are not clinical labels.
const clinicalText = (value) => {
  if (Array.isArray(value)) return value.flatMap(clinicalText);
  if (value && typeof value === "object") return strings([value.k, value.n]);
  return strings(value);
};

const projectDataset = (dataset, resource = {}) => {
  const result = {
    dataset_id_gs: strings(dataset.dataset_id),
    dataset_name_gs: strings(dataset.dataset_name),
    description_gs: strings(dataset.desc),
    data_resource_name_gs: strings([
      dataset.data_resource_id, dataset.data_resource_name,
      resource.data_resource_id, resource.id, resource.resource_name,
    ]),
    primary_dataset_scope_gs: strings(dataset.primary_dataset_scope),
    published_in_gs: strings(dataset.published_in),
    program_name_gs: strings(dataset.program_name),
    project_name_gs: strings(dataset.project_name),
  };
  for (const field of CLINICAL_FIELDS) {
    // These two loader source names differ from the legacy mapping/query names.
    const alias = field === "donor_disease_diagnosis" ? "donor_disease"
      : field === "project_anatomic_site" ? "project_anatomic_site_studied" : field;
    result[`${field}_gs`] = strings([
      clinicalText(dataset[field]),
      ...(alias === field ? [] : [clinicalText(dataset[alias])]),
    ]);
  }
  result.projects_gs = strings((dataset.projects || []).flatMap((project) => [
    project.p_k, clinicalText(project.p_v),
  ]));
  result.additional_gs = strings((dataset.additional || []).flatMap((attribute) => [
    attribute.attr_name, clinicalText(attribute.attr_set),
  ]));
  return result;
};

const projectResource = (resource) => ({
  data_resource_id_gs: strings(resource.data_resource_id || resource.id),
  resource_name_gs: strings(resource.resource_name),
  description_gs: strings(resource.description),
  resource_type_gs: strings(resource.resource_type),
  data_content_type_gs: strings(resource.data_content_type),
});

module.exports = {
  DATASET_SEARCH_FIELDS, RESOURCE_SEARCH_FIELDS, projectDataset, projectResource,
};
