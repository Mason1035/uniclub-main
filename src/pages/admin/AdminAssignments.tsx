import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Clock, Download, Plus, RefreshCw, Trash2, Users } from 'lucide-react';
import { AssignmentFacts, AssignmentPicker, AssignmentStatus } from '../../components/assignments/AssignmentPanels';
import { assignmentApi, assignmentDate, assignmentError, assignmentFileSize, type Assignment, type AssignmentRow } from '../../lib/assignmentApi';
import { useAdminSession } from './adminSession';
import { AdminButton, Badge, EmptyState, ErrorState, Field, LoadingState, Modal, PageHeader, Panel, SelectInput, StatCard, TextInput } from './components';
import AssignmentPublishForm from './AssignmentPublishForm';

export default function AdminAssignments() {
  const admin = useAdminSession();
  const client = useQueryClient();
  const key = ['assignments', 'admin', admin?.id];
  const [activeId, setActiveId] = useState('');
  const [creating, setCreating] = useState(false);
  const [removing, setRemoving] = useState<Assignment | null>(null);
  const [info, setInfo] = useState('');
  const list = useQuery({ queryKey: key, queryFn: ({ signal }) => assignmentApi.list(true, signal), enabled: Boolean(admin?.id) });
  const assignments = list.data || [];
  const active = assignments.find(item => item._id === activeId) || assignments[0];
  const saved = (assignment: Assignment, warning?: string) => {
    client.setQueryData<Assignment[]>(key, current => [assignment, ...(current || []).filter(item => item._id !== assignment._id)]);
    setActiveId(assignment._id);
    setCreating(false);
    setInfo(warning || (assignment.status === 'publishing' ? '作业已保存，请重试发布。' : '作业已发布，站内通知已发送。'));
    void list.refetch();
  };
  const publish = useMutation({
    mutationFn: assignmentApi.publish,
    onSuccess: result => saved(result.assignment, result.warning),
    onError: () => void list.refetch(),
  });

  return <>
    <PageHeader title="作业管理" subtitle="发布班级作业、设置文件要求，查看和下载提交记录。" actions={
      <AdminButton onClick={() => { setInfo(''); publish.reset(); setCreating(true); }} disabled={publish.isPending}>
        <Plus size={16} aria-hidden="true" />新建作业
      </AdminButton>
    } />
    {info && <p className="mb-4 rounded-2xl bg-primary/10 px-4 py-3 text-sm" role="status">{info}</p>}
    {publish.isError && <p className="mb-4 text-sm text-destructive" role="alert">{assignmentError(publish.error)}</p>}
    {list.isPending ? <Panel><LoadingState label="正在读取作业…" /></Panel>
      : list.isError ? <Panel><ErrorState message={assignmentError(list.error)} onRetry={() => void list.refetch()} /></Panel>
      : !active ? <Panel><EmptyState title="还没有作业" description="设置提交要求和截止时间后，发布第一份作业。"
        action={<AdminButton onClick={() => setCreating(true)}>新建作业</AdminButton>} /></Panel>
      : <>
        <div className="mb-5 grid items-start gap-5 xl:grid-cols-[minmax(265px,1fr)_minmax(0,2fr)]">
          <Panel title="作业列表" description={`共 ${assignments.length} 项`}>
            <AssignmentPicker assignments={assignments} selectedId={active._id} disabled={publish.isPending}
              onSelect={id => { setActiveId(id); setInfo(''); publish.reset(); }} />
          </Panel>
          <Panel title={active.title} actions={<AssignmentStatus assignment={active} />}>
            <AssignmentFacts assignment={active} />
            {active.status === 'publishing' && <p className="mt-4 text-sm text-muted-foreground">请重试发布，完成存储目录和通知的创建。</p>}
            {active.status === 'deleting' && <p className="mt-4 text-sm text-muted-foreground">删除尚未完成，可以沿用原设置继续处理。</p>}
            <div className="mt-5 flex flex-wrap gap-2">
              {active.status === 'publishing' && <AdminButton variant="secondary" loading={publish.isPending} onClick={() => {
                setInfo('');
                publish.mutate(active._id);
              }}><RefreshCw size={16} aria-hidden="true" />重试发布</AdminButton>}
              <AdminButton variant="danger-outline" disabled={publish.isPending} onClick={() => setRemoving(active)}>
                <Trash2 size={16} aria-hidden="true" />{active.status === 'deleting' ? '继续删除' : '删除作业'}
              </AdminButton>
            </div>
          </Panel>
        </div>
        {(active.status === 'open' || active.status === 'closed') &&
          <SubmissionOverview key={active._id} assignmentId={active._id} identity={admin?.id} />}
      </>}
    {creating && <AssignmentPublishForm onClose={() => setCreating(false)} onCreated={saved} onFailed={() => void list.refetch()} />}
    {removing && <AssignmentDeleteDialog assignment={removing} onClose={() => setRemoving(null)}
      onFailure={() => void list.refetch()} onDeleted={deleteFiles => {
        client.setQueryData<Assignment[]>(key, current => current?.filter(item => item._id !== removing._id));
        void client.invalidateQueries({ queryKey: ['assignments', 'member'] });
        void list.refetch();
        setRemoving(null);
        setInfo(deleteFiles ? '作业记录和 COS 文件已删除。' : '作业记录已删除，COS 文件已保留。');
      }} />}
  </>;
}

function AssignmentDeleteDialog({ assignment, onClose, onFailure, onDeleted }: {
  assignment: Assignment;
  onClose: () => void;
  onFailure: () => void;
  onDeleted: (deleteFiles: boolean) => void;
}) {
  const [deleteFiles, setDeleteFiles] = useState(assignment.deleteFiles ?? false);
  const [attempted, setAttempted] = useState(false);
  const locked = useRef(false);
  const deleting = useMutation({
    mutationFn: (removeFiles: boolean) => assignmentApi.remove(assignment._id, removeFiles),
    onSuccess: (_, removeFiles) => onDeleted(removeFiles),
    onError: onFailure,
    onSettled: () => { locked.current = false; },
  });
  return <Modal open title={assignment.status === 'deleting' ? '继续删除作业' : '确认删除作业'}
    description="删除会移除这份作业及提交记录。保留的文件将继续占用存储空间。"
    onClose={() => { if (!locked.current) onClose(); }} width="max-w-md">
    <p className="mb-4 break-words text-sm font-semibold">{assignment.title}</p>
    <label className="flex items-start gap-2.5 rounded-xl border border-border p-3 text-sm">
      <input type="checkbox" checked={deleteFiles} disabled={assignment.status === 'deleting' || attempted}
        onChange={event => setDeleteFiles(event.target.checked)} className="mt-0.5 size-4 shrink-0 accent-primary" />
      <span>同时永久删除该作业目录中的腾讯云 COS 文件</span>
    </label>
    {deleting.isError && <p role="alert" className="mt-4 text-sm text-destructive">{assignmentError(deleting.error)}</p>}
    <div className="mt-5 flex flex-wrap justify-end gap-2">
      <AdminButton variant="secondary" disabled={deleting.isPending} onClick={onClose}>取消</AdminButton>
      <AdminButton variant="danger" loading={deleting.isPending} onClick={() => {
        if (locked.current) return;
        locked.current = true;
        setAttempted(true);
        deleting.mutate(deleteFiles);
      }}>{deleting.isError ? '重试删除' : '确认删除'}</AdminButton>
    </div>
  </Modal>;
}

function SubmissionOverview({ assignmentId, identity }: { assignmentId: string; identity?: string }) {
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('all');
  const overview = useQuery({
    queryKey: ['assignments', 'overview', identity, assignmentId],
    queryFn: ({ signal }) => assignmentApi.overview(assignmentId, signal),
  });
  if (overview.isPending) return <Panel><LoadingState label="正在读取提交名单…" /></Panel>;
  if (overview.isError) return <Panel><ErrorState message={assignmentError(overview.error)} onRetry={() => void overview.refetch()} /></Panel>;

  const rows = overview.data.rows;
  const roster = rows.filter(row => !row.outsideRoster);
  const submitted = roster.filter(row => row.submission).length;
  const keyword = search.trim().toLocaleLowerCase();
  const filtered = rows.filter(row => (
    `${row.name} ${row.studentId} ${row.submission?.originalFilename || ''}`.toLocaleLowerCase().includes(keyword)
    && (status === 'all' || Boolean(row.submission) === (status === 'submitted'))
  ));

  return <>
    <div className="mb-5 grid gap-3 sm:grid-cols-3">
      <StatCard icon={<Users size={20} aria-hidden="true" />} label="名单人数" value={roster.length} />
      <StatCard icon={<CheckCircle2 size={20} aria-hidden="true" />} label="已提交" value={submitted} />
      <StatCard icon={<Clock size={20} aria-hidden="true" />} label="未提交" value={roster.length - submitted} />
    </div>
    <Panel title="提交名单" description={`当前显示 ${filtered.length} 条记录`} actions={<AdminButton variant="secondary" loading={overview.isFetching}
      onClick={() => void overview.refetch()}><RefreshCw size={16} aria-hidden="true" />刷新名单</AdminButton>}>
      <div className="mb-4 grid gap-3 sm:grid-cols-[minmax(0,1fr)_150px]">
        <Field label="搜索名单">
          <TextInput type="search" placeholder="姓名、学号或文件名" value={search} maxLength={120} onChange={event => setSearch(event.target.value)} />
        </Field>
        <Field label="提交状态">
          <SelectInput value={status} onChange={event => setStatus(event.target.value)} options={[
            { value: 'all', label: '全部' },
            { value: 'submitted', label: '已提交' },
            { value: 'missing', label: '未提交' },
          ]} />
        </Field>
      </div>
      {!filtered.length ? <EmptyState title={rows.length ? '没有符合条件的记录' : '班级名单为空'}
        description={rows.length ? '可以更换搜索词或筛选条件。' : '可在班级成员页面维护名单。'} />
        : <ul className="divide-y divide-border rounded-2xl border border-border bg-card/60 px-4">
          {filtered.map(row => <SubmissionRow assignmentId={assignmentId} row={row} key={row.id} />)}
        </ul>}
    </Panel>
  </>;
}

function SubmissionRow({ assignmentId, row }: { assignmentId: string; row: AssignmentRow }) {
  const { submission } = row;
  const withdrawalPending = submission?.withdrawalPending;
  const download = useMutation({
    mutationFn: () => assignmentApi.download(assignmentId, row.id),
    onSuccess: url => window.location.assign(url),
  });
  return <li className="grid gap-2 py-3 text-sm sm:grid-cols-[minmax(8rem,1fr)_auto_minmax(0,1.6fr)_auto] sm:items-center sm:gap-4">
    <div className="min-w-0">
      <strong className="block break-words">{row.name}</strong>
      <span className="break-all text-xs text-muted-foreground">{row.studentId}{row.outsideRoster ? ' · 名单外' : ''}</span>
    </div>
    <div><Badge tone={withdrawalPending ? 'warning' : submission ? 'success' : 'neutral'}>
      {withdrawalPending ? '撤回待完成' : submission ? '已提交' : '未提交'}
    </Badge>
      {!row.registered && <span className="ml-2 whitespace-nowrap text-xs text-muted-foreground">未开通账号</span>}
    </div>
    {submission && <>
      <div className="min-w-0">
        <p className="break-all">{submission.originalFilename}</p>
        <p className="mt-1 text-xs text-muted-foreground"><time dateTime={submission.submittedAt}>{assignmentDate(submission.submittedAt)}</time> · {assignmentFileSize(submission.fileSize)}</p>
      </div>
      <div><AdminButton variant="secondary" disabled={withdrawalPending} loading={download.isPending} onClick={() => download.mutate()}
        aria-label={`下载 ${row.name} 的作业`}><Download size={16} aria-hidden="true" />下载</AdminButton></div>
      {download.isError && <p role="alert" className="text-xs text-destructive sm:col-start-3 sm:col-span-2">{assignmentError(download.error)}</p>}
    </>}
  </li>;
}
