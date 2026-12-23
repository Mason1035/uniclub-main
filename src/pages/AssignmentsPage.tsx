import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, CheckCircle2, Download, Trash2, Upload } from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import { AssignmentFacts, AssignmentPicker, AssignmentStatus } from '../components/assignments/AssignmentPanels';
import PageHeading from '../components/PageHeading';
import PageShell from '../components/PageShell';
import { useUser } from '../context/userContextState';
import { assignmentApi, assignmentDate, assignmentError, assignmentFileSize, type Assignment, type Submission } from '../lib/assignmentApi';
import { hasPermission } from '../lib/roles';
import { AdminButton, EmptyState, ErrorState, Field, LoadingState, Panel } from './admin/components';

export default function AssignmentsPage() {
  const { user } = useUser();
  const client = useQueryClient();
  const [params, setParams] = useSearchParams();
  const [submissionBusy, setSubmissionBusy] = useState(false);
  const listKey = ['assignments', 'member', user.id];
  const list = useQuery({
    queryKey: listKey,
    queryFn: ({ signal }) => assignmentApi.list(false, signal),
    enabled: Boolean(user.id),
  });
  const assignments = list.data || [];
  const linkedId = params.get('assignment');
  const linked = assignments.find(assignment => assignment._id === linkedId);
  const chosen = linked || assignments[0];

  return <PageShell className="editorial-titles">
    <Link to="/functions" className="mb-5 inline-flex items-center gap-2 text-sm text-primary"><ArrowLeft size={16} aria-hidden="true" />返回功能</Link>
    <PageHeading title="作业提交" description="查看班级作业要求和截止时间，提交并下载自己的文件。"
      actions={hasPermission(user, 'system:manage') && <Link to="/admin/assignments" className="ed-button secondary">管理作业</Link>} />
    {list.isPending ? <Panel><LoadingState label="正在读取作业…" /></Panel>
      : list.isError ? <Panel><ErrorState message={assignmentError(list.error)} onRetry={() => void list.refetch()} /></Panel>
      : !chosen ? <Panel><EmptyState title={linkedId ? '这份作业已不可用' : '暂时没有作业'} description="管理员发布作业后，可以在这里查看并提交。" /></Panel>
      : <>
        {linkedId && !linked && <p className="mb-4 text-sm text-muted-foreground" role="status">通知中的作业已不可用，以下为当前作业。</p>}
        <div className="grid items-start gap-5 lg:grid-cols-[minmax(270px,1fr)_minmax(0,2fr)]">
          <Panel title="全部作业" description={`共 ${assignments.length} 项`}>
            <AssignmentPicker assignments={assignments} selectedId={chosen._id} disabled={submissionBusy} member
              onSelect={id => setParams({ assignment: id }, { replace: true, preventScrollReset: true })} />
          </Panel>
          <AssignmentDetail key={`${user.id}:${chosen._id}`} assignment={chosen} onBusyChange={setSubmissionBusy}
            onRefresh={() => void list.refetch()}
            onSubmissionChange={async submission => {
              await client.cancelQueries({ queryKey: listKey, exact: true });
              client.setQueryData<Assignment[]>(listKey, current => current?.map(item =>
                item._id === chosen._id ? { ...item, submission } : item));
              void client.invalidateQueries({ queryKey: ['assignments', 'overview'] });
            }} />
        </div>
      </>}
  </PageShell>;
}

function AssignmentDetail({ assignment, onBusyChange, onRefresh, onSubmissionChange }: {
  assignment: Assignment;
  onBusyChange: (busy: boolean) => void;
  onRefresh: () => void;
  onSubmissionChange: (submission: Submission | null) => Promise<void>;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [fileError, setFileError] = useState('');
  const [percent, setPercent] = useState(0);
  const [deadlinePassed, setDeadlinePassed] = useState(() => Date.parse(assignment.dueAt) <= Date.now());
  const busy = useRef(false);
  const confirmDialog = useRef<HTMLDialogElement>(null);
  const [withdrawalTarget, setWithdrawalTarget] = useState<Submission | null>(null);
  const dialogTitleId = useId();
  const dialogDescriptionId = useId();
  const submission = assignment.submission;
  const closed = assignment.status !== 'open' || deadlinePassed;
  const finishOperation = () => {
    busy.current = false;
    onBusyChange(false);
  };
  const upload = useMutation({
    mutationFn: (candidate: File) => assignmentApi.submit(assignment._id, candidate, event => {
      setPercent(Math.round((event.progress ?? 0) * 100));
    }),
    onSuccess: result => {
      setFile(null);
      return onSubmissionChange(result);
    },
    onError: error => {
      setFileError(assignmentError(error));
      onRefresh();
    },
    onSettled: finishOperation,
  });
  const withdraw = useMutation({
    mutationFn: (submissionId: string) => assignmentApi.withdraw(assignment._id, submissionId),
    onSuccess: () => onSubmissionChange(null),
    onError: onRefresh,
    onSettled: finishOperation,
  });
  const download = useMutation({
    mutationFn: () => assignmentApi.download(assignment._id),
    onSuccess: url => window.location.assign(url),
  });
  useEffect(() => {
    const update = () => setDeadlinePassed(Date.parse(assignment.dueAt) <= Date.now());
    const interval = window.setInterval(update, 5000);
    update();
    return () => window.clearInterval(interval);
  }, [assignment.dueAt]);

  const chooseFile = (candidate?: File) => {
    setFile(null);
    setFileError('');
    if (!candidate) return;
    const extension = /\.([a-z\d]+)$/i.exec(candidate.name)?.[1]?.toLowerCase();
    if (!extension || !assignment.allowedExtensions.includes(extension)) {
      setFileError('这个文件格式不符合要求，请重新选择。');
      return;
    }
    if (candidate.size === 0 || candidate.size > assignment.maxSizeMb * 1024 ** 2) {
      setFileError(candidate.size === 0 ? '不能提交空文件。' : `文件大小不能超过 ${assignment.maxSizeMb} MB。`);
      return;
    }
    setFile(candidate);
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!file || closed || Date.parse(assignment.dueAt) <= Date.now() || submission || busy.current) return;
    busy.current = true;
    onBusyChange(true);
    setFileError('');
    setPercent(0);
    upload.mutate(file);
  };
  const askToWithdraw = () => {
    const dialog = confirmDialog.current;
    if (!dialog || !submission || busy.current) return;
    setWithdrawalTarget(submission);
    dialog.returnValue = '';
    dialog.showModal();
  };
  const finishConfirmation = (dialog: HTMLDialogElement) => {
    const confirmed = dialog.returnValue === 'withdraw';
    dialog.returnValue = '';
    if (!confirmed || !withdrawalTarget || busy.current) return;
    busy.current = true;
    onBusyChange(true);
    download.reset();
    withdraw.mutate(withdrawalTarget.id);
  };

  return <Panel title={assignment.title} actions={<AssignmentStatus assignment={assignment} member />}>
    <AssignmentFacts assignment={assignment} />
    <div className="mt-6 border-t border-border pt-5">
      <h3 className="mb-3 text-sm font-semibold">我的提交</h3>
      {submission ? <div className="rounded-2xl bg-primary/10 p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="flex items-start gap-2 break-all text-sm font-semibold"><CheckCircle2 className="shrink-0 text-primary" size={18} aria-hidden="true" />{submission.originalFilename}</p>
            <p className="mt-1.5 text-xs text-muted-foreground">{assignmentDate(submission.submittedAt)} 提交 · {assignmentFileSize(submission.fileSize)}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <AdminButton type="button" variant="secondary" loading={download.isPending}
              disabled={withdraw.isPending || submission.withdrawalPending} onClick={() => download.mutate()}>
              <Download size={16} aria-hidden="true" />下载我的作业
            </AdminButton>
            {(!closed || submission.withdrawalPending) && <AdminButton type="button" variant="danger-outline"
              disabled={download.isPending} loading={withdraw.isPending} onClick={askToWithdraw}>
              <Trash2 size={16} aria-hidden="true" />{submission.withdrawalPending || withdraw.isError ? '重试撤回' : '撤回提交'}
            </AdminButton>}
          </div>
        </div>
        {withdraw.isPending && <p role="status" className="mt-3 text-sm text-muted-foreground">正在撤回并删除原文件…</p>}
        {!withdraw.isPending && submission.withdrawalPending && <p className="mt-3 text-sm text-muted-foreground">撤回尚未完成，请重试。</p>}
        {download.isError && <p role="alert" className="mt-3 text-sm text-destructive">{assignmentError(download.error)}</p>}
      </div> : closed && !upload.isPending ? <p className="text-sm text-muted-foreground">这份作业已停止收集，你尚未提交。</p>
        : <form onSubmit={submit} aria-busy={upload.isPending} className="space-y-3">
          <Field label="选择作业文件" hint="每份作业保留一份文件，截止前可以撤回后重新提交。">
            <input type="file" accept={assignment.allowedExtensions.map(extension => `.${extension}`).join(',')} disabled={upload.isPending}
              onChange={event => {
                chooseFile(event.currentTarget.files?.[0]);
                event.currentTarget.value = '';
              }}
              className="block w-full cursor-pointer rounded-xl border border-dashed border-border bg-background/70 p-2 text-sm text-foreground file:mr-3 file:cursor-pointer file:rounded-full file:border-0 file:bg-primary/10 file:px-4 file:py-2.5 file:font-semibold file:text-primary focus-visible:ring-2 focus-visible:ring-ring" />
          </Field>
          {file && <p className="break-all text-sm text-muted-foreground">{file.name} · {assignmentFileSize(file.size)}</p>}
          {upload.isPending && <div className="space-y-1.5" role="status">
            <progress className="block h-2 w-full accent-primary" aria-label="作业上传进度" max={100} value={percent} />
            <p className="text-xs text-muted-foreground">{percent >= 100 ? '正在保存作业，请稍候…' : `正在上传 ${percent}%`}</p>
          </div>}
          {fileError && <p role="alert" className="text-sm text-destructive">{fileError}</p>}
          <AdminButton type="submit" disabled={!file} loading={upload.isPending}><Upload size={16} aria-hidden="true" />提交作业</AdminButton>
        </form>}
      {withdraw.isSuccess && !submission && <p role="status" className="mt-3 text-sm text-primary">
        {closed ? '提交已撤回，原文件已删除。' : '原文件已删除，可以在截止前重新提交。'}
      </p>}
      {withdraw.isError && <p role="alert" className="mt-3 text-sm text-destructive">{assignmentError(withdraw.error)}</p>}
    </div>
    <dialog ref={confirmDialog} aria-labelledby={dialogTitleId} aria-describedby={dialogDescriptionId}
      onClose={event => finishConfirmation(event.currentTarget)}
      className="m-auto w-[calc(100%_-_2rem)] max-w-md overscroll-contain rounded-2xl border border-border bg-card p-5 text-card-foreground shadow-xl backdrop:overflow-hidden backdrop:overscroll-contain backdrop:bg-black/50">
      <h1 id={dialogTitleId} className="text-lg font-semibold">撤回这份作业？</h1>
      <p id={dialogDescriptionId} className="mt-2 break-words text-sm text-muted-foreground">
        「{withdrawalTarget?.originalFilename}」会被删除。
        {closed ? '作业已截止，本次操作只会完成文件删除。' : '作业截止前可以重新上传一份文件。'}
      </p>
      <form method="dialog" className="mt-5 flex flex-wrap justify-end gap-2">
        <AdminButton type="submit" variant="secondary" value="cancel" autoFocus>取消</AdminButton>
        <AdminButton type="submit" variant="danger" value="withdraw">确认撤回</AdminButton>
      </form>
    </dialog>
  </Panel>;
}
