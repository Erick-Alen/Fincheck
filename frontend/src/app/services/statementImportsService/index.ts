import { httpClient } from '../httpClient';

export type StatementImportStatus =
  | 'PENDING'
  | 'PROCESSING'
  | 'READY_FOR_REVIEW'
  | 'COMMITTED'
  | 'FAILED';

export type StatementImportSuggestionSource = 'keyword' | 'model' | 'manual' | 'none';

export interface StatementImportSummary {
  id: string;
  bankAccountId: string;
  timeZone: string;
  createdAt: string;
  status: StatementImportStatus;
  revision: number;
  totalRows: number;
  duplicateCount: number;
  skippedCount: number;
  unresolvedCount: number;
  importedCount: number;
  errorMessage: string | null;
}

export interface StatementImportItem {
  id: string;
  rowNumber: number;
  day: string;
  signedAmountCents: number;
  name: string;
  type: 'INCOME' | 'OUTCOME';
  categoryId: string | null;
  suggestionSource: StatementImportSuggestionSource;
  duplicate: boolean;
  skip: boolean;
  transactionId: string | null;
}

export interface StatementImportListResponse {
  items: StatementImportSummary[];
  page: number;
  pageSize: number;
  total: number;
}

export interface StatementImportDetailResponse extends StatementImportSummary {
  items: StatementImportItem[];
  page: number;
  pageSize: number;
  total: number;
}

export interface UpdateStatementImportItemPayload {
  revision: number;
  name?: string;
  type?: 'INCOME' | 'OUTCOME';
  categoryId?: string | null;
  skip?: boolean;
}

export interface UpdateStatementImportItemResponse {
  item: StatementImportItem;
  summary: StatementImportSummary;
}

export const statementImportsService = {
  async upload(params: {
    file: File;
    bankAccountId: string;
    timeZone: string;
  }): Promise<{ id: string; status: 'PENDING' }> {
    const formData = new FormData();
    formData.append('file', params.file);
    formData.append('bankAccountId', params.bankAccountId);
    formData.append('timeZone', params.timeZone);
    const { data } = await httpClient.post<{ id: string; status: 'PENDING' }>(
      '/imports/statements',
      formData,
    );
    return data;
  },

  async list(params: { page?: number; pageSize?: number } = {}): Promise<StatementImportListResponse> {
    const { data } = await httpClient.get<StatementImportListResponse>('/imports/statements', {
      params,
    });
    return data;
  },

  async getDetail(
    batchId: string,
    params: { page?: number; pageSize?: number } = {},
  ): Promise<StatementImportDetailResponse> {
    const { data } = await httpClient.get<StatementImportDetailResponse>(
      `/imports/statements/${batchId}`,
      { params },
    );
    return data;
  },

  async updateItem(
    batchId: string,
    itemId: string,
    payload: UpdateStatementImportItemPayload,
  ): Promise<UpdateStatementImportItemResponse> {
    const { data } = await httpClient.patch<UpdateStatementImportItemResponse>(
      `/imports/statements/${batchId}/items/${itemId}`,
      payload,
    );
    return data;
  },

  async commit(
    batchId: string,
    payload: { confirm: true; revision: number },
  ): Promise<StatementImportSummary> {
    const { data } = await httpClient.post<StatementImportSummary>(
      `/imports/statements/${batchId}/commit`,
      payload,
    );
    return data;
  },
};
