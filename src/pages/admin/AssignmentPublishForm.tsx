import { useRef, useState, type FormEvent } from 'react';
import { useMutation } from '@tanstack/react-query';
import { assignmentApi, assignmentError, type Assignment } from '../../lib/assignmentApi';
import { AdminButton, Field, Modal, TextArea, TextInput } from './components';

export default function AssignmentPublishForm({ onClose, onCreated, onFailed }: {
  onClose: () => void;
  onCreated: (assignment: Assignment, warning?: string) => void;
  onFailed: () => void;
}) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [dueAt, setDueAt] = useState('');
  const [extensions, setExtensions] = useState('zip');
  const [size, setSize] = useState('20');
  const [error, setError] = useState('');
  const locked = useRef(false);
  const publish = useMutation({
    mutationFn: assignmentApi.create,
    onSuccess: result => onCreated(result.assignment, result.warning),
    onError: cause => { setError(assignmentError(cause)); onFailed(); },
    onSettled: () => { locked.current = false; },
  });

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (locked.current) return;
    const allowedExtensions = [...new Set(extensions.split(/[,，、\s]+/)
      .filter(Boolean).map(extension => extension.toLowerCase().replace(/^\./, '')))];
    const deadline = new Date(dueAt);
    const maxSizeMb = Number(size);
    if (!title.trim()) { setError('请填写作业标题。'); return; }
    if (!Number.isFinite(deadline.getTime()) || deadline.getTime() <= Date.now()) {
      setError('请选择晚于当前时间的截止时间。');
      return;
    }
    if (!allowedExtensions.length || allowedExtensions.length > 12 || allowedExtensions.some(extension => !/^[a-z0-9]{1,10}$/.test(extension))) {
      setError('请输入 1～12 个文件扩展名，每个扩展名由 1～10 个字母或数字组成。');
      return;
    }
    if (!Number.isInteger(maxSizeMb) || maxSizeMb < 1 || maxSizeMb > 50) {
      setError('大小上限须为 1～50 MB 的整数。');
      return;
    }
    setError('');
    locked.current = true;
    publish.mutate({ title: title.trim(), description: description.trim(), dueAt: deadline.toISOString(), allowedExtensions, maxSizeMb });
  };

  return <Modal open title="发布作业" description="发布成功后，同学会收到站内通知，可以在截止前上传作业。"
    onClose={() => { if (!locked.current) onClose(); }}>
    <form onSubmit={submit} aria-busy={publish.isPending} className="space-y-4">
      <Field label="作业标题" required>
        <TextInput required maxLength={120} placeholder="例如：软件工程实验一" value={title} disabled={publish.isPending} onChange={event => setTitle(event.target.value)} />
      </Field>
      <Field label="作业说明" hint="可填写作业内容、命名规范和其他提交要求。">
        <TextArea maxLength={4000} rows={5} value={description} disabled={publish.isPending} onChange={event => setDescription(event.target.value)} />
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="截止时间" hint="按设备本地时间填写。" required>
          <TextInput type="datetime-local" required value={dueAt} disabled={publish.isPending} onChange={event => setDueAt(event.target.value)} />
        </Field>
        <Field label="大小上限（MB）" required>
          <TextInput type="number" required min={1} max={50} step={1} value={size} disabled={publish.isPending} onChange={event => setSize(event.target.value)} />
        </Field>
      </div>
      <Field label="允许的文件格式" hint="填写扩展名，用逗号分隔。例如 zip, rar, pdf，最多 12 项。" required>
        <TextInput required maxLength={160} autoCapitalize="none" spellCheck={false} value={extensions} disabled={publish.isPending}
          onChange={event => setExtensions(event.target.value)} />
      </Field>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <AdminButton type="button" variant="secondary" disabled={publish.isPending} onClick={onClose}>取消</AdminButton>
        <AdminButton type="submit" loading={publish.isPending}>发布作业</AdminButton>
      </div>
    </form>
  </Modal>;
}
