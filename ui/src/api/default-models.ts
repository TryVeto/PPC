import type { CompanyDefaultModel, JobTypeModelsView, UpdateJobTypeModels, CompanyDefaultModelsView, UpdateCompanyDefaultModel } from "@paperclipai/shared";
import { api } from "./client";

export const defaultModelsApi = {
  get: (companyId: string) => api.get<CompanyDefaultModelsView>(`/companies/${companyId}/default-models`),
  update: (companyId: string, value: UpdateCompanyDefaultModel) =>
    api.put<CompanyDefaultModel>(`/companies/${companyId}/default-models`, value),
};

export const jobTypeModelsApi = {
  get: (companyId: string) => api.get<JobTypeModelsView>(`/companies/${companyId}/job-type-models`),
  update: (companyId: string, value: UpdateJobTypeModels) =>
    api.put<UpdateJobTypeModels>(`/companies/${companyId}/job-type-models`, value),
};
