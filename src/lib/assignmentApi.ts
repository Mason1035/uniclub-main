import axios, { type AxiosProgressEvent } from 'axios';
import api from './axios';

export interface Submission {
  id: string;
  originalFilename: string;
  fileSize: number;
  submittedAt: string;
  withdrawalPending?: boolean;
}

export interface AssignmentInput {
  title: string;
  description: string;
  dueAt: string;
  allowedExtensions: string[];
  maxSizeMb: number;
}

export interface Assignment extends AssignmentInput {
  _id: string;
  status: 'publishing' | 'open' | 'closed' | 'deleting';
  createdAt: string;
  submission?: Submission | null;
  deleteFiles?: boolean;
}

export interface AssignmentRow {
  id: string;
  name: string;
  studentId: string;
  registered: boolean;
  submission: Submission | null;
  outsideRoster?: boolean;
}

interface AssignmentOverview {
  assignment: Assignment;
  rows: AssignmentRow[];
}

const dateFormatter = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
export const assignmentDate = (value: string) => dateFormatter.format(new Date(value));
export const assignmentFileSize = (bytes: number) => bytes >= 1024 ** 2
  ? `${(bytes / 1024 ** 2).toFixed(2)} MB`
  : `${(bytes / 1024).toFixed(1)} KB`;

const memberBase = '/api/assignments';
const adminBase = '/api/admin/assignments';
const operationTimeout = { timeout: 300000 };
const assignmentPath = (base: string, id: string) => `${base}/${encodeURIComponent(id)}`;

export const assignmentApi = {
  async list(admin = false, signal?: AbortSignal) {
    const { data } = await api.get<{ assignments: Assignment[] }>(admin ? adminBase : memberBase, { signal });
    return data.assignments;
  },
  async create(input: AssignmentInput) {
    const { data } = await api.post<{ assignment: Assignment; warning?: string }>(adminBase, input, operationTimeout);
    return data;
  },
  async publish(id: string) {
    const { data } = await api.post<{ assignment: Assignment; warning?: string }>(`${assignmentPath(adminBase, id)}/publish`, {}, operationTimeout);
    return data;
  },
  async overview(id: string, signal?: AbortSignal) {
    const { data } = await api.get<AssignmentOverview>(`${assignmentPath(adminBase, id)}/submissions`, { signal });
    return data;
  },
  async submit(id: string, file: File, onUploadProgress: (event: AxiosProgressEvent) => void) {
    const form = new FormData();
    form.append('file', file);
    const { data } = await api.post<{ submission: Submission }>(`${assignmentPath(memberBase, id)}/submission`, form, {
      headers: { 'Content-Type': undefined }, ...operationTimeout, onUploadProgress,
    });
    return data.submission;
  },
  async withdraw(id: string, submissionId: string) {
    await api.delete(`${assignmentPath(memberBase, id)}/submission`, {
      data: { submissionId }, ...operationTimeout,
    });
  },
  async download(id: string, rowId?: string) {
    const path = rowId ? `${assignmentPath(adminBase, id)}/submissions/${encodeURIComponent(rowId)}/download`
      : `${assignmentPath(memberBase, id)}/download`;
    const { data } = await api.get<{ url: string }>(path);
    const url = new URL(data.url);
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('下载地址无效。');
    return url.href;
  },
  async remove(id: string, deleteFiles: boolean) {
    await api.delete(assignmentPath(adminBase, id), { data: { deleteFiles }, ...operationTimeout });
  },
};

export function assignmentError(error: unknown) {
  if (axios.isAxiosError(error)) {
    const message = error.response?.data?.error;
    if (typeof message === 'string' && /[\u4e00-\u9fff]/.test(message)) return message;
    if (error.response?.status === 401) return '登录已失效，请重新登录。';
    if (error.response?.status === 403) return '当前账号没有操作权限。';
    if (error.response?.status === 413) return '文件超过上传大小限制。';
    if (!error.response) return '网络请求未完成，请检查连接后重试。';
  }
  return '操作暂时未完成，请稍后重试。';
}
