import { CalendarClock, ChevronRight, FileText } from 'lucide-react';
import { Badge } from '../../pages/admin/components';
import { assignmentDate, type Assignment } from '../../lib/assignmentApi';

export function AssignmentStatus({ assignment, member = false }: { assignment: Assignment; member?: boolean }) {
  if (member && assignment.submission?.withdrawalPending) return <Badge tone="warning">撤回待完成</Badge>;
  if (member && assignment.submission) return <Badge tone="success">已提交</Badge>;
  if (assignment.status === 'publishing') return <Badge tone="warning">待发布</Badge>;
  if (assignment.status === 'deleting') return <Badge tone="danger">清理中</Badge>;
  if (assignment.status === 'closed' || Date.parse(assignment.dueAt) <= Date.now()) return <Badge>已截止</Badge>;
  return <Badge tone="success">收集中</Badge>;
}

export function AssignmentPicker({ assignments, selectedId, disabled, onSelect, member = false }: {
  assignments: Assignment[];
  selectedId: string;
  disabled?: boolean;
  onSelect: (id: string) => void;
  member?: boolean;
}) {
  return <nav aria-label="作业列表">
    <ul className="space-y-2">
      {assignments.map(assignment => {
        const selected = assignment._id === selectedId;
        return <li key={assignment._id}>
          <button type="button"
            aria-current={selected ? 'true' : undefined}
            disabled={disabled}
            onClick={() => onSelect(assignment._id)}
            className={`flex min-h-16 w-full items-center gap-3 rounded-2xl border px-3 py-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-wait ${selected ? 'border-primary/45 bg-primary/10' : 'border-transparent hover:bg-muted'}`}>
            <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-card text-primary"><FileText size={18} aria-hidden="true" /></span>
            <span className="min-w-0 flex-1">
              <span className="block break-words text-sm font-semibold text-foreground">{assignment.title}</span>
              <span className="mt-1 block text-xs text-muted-foreground">{assignmentDate(assignment.dueAt)} 截止</span>
            </span>
            <span className="shrink-0"><AssignmentStatus assignment={assignment} member={member} /></span>
            <ChevronRight className="hidden shrink-0 text-muted-foreground sm:block" size={14} aria-hidden="true" />
          </button>
        </li>;
      })}
    </ul>
  </nav>;
}

export function AssignmentFacts({ assignment }: { assignment: Assignment }) {
  return <>
    <dl className="grid gap-3 rounded-2xl border border-border bg-muted/40 p-4 text-sm sm:grid-cols-3">
      <div>
        <dt className="flex items-center gap-1.5 text-xs text-muted-foreground"><CalendarClock size={14} aria-hidden="true" />截止时间</dt>
        <dd className="mt-1.5 font-medium"><time dateTime={assignment.dueAt}>{assignmentDate(assignment.dueAt)}</time></dd>
      </div>
      <div className="min-w-0">
        <dt className="text-xs text-muted-foreground">文件格式</dt>
        <dd className="mt-1.5 break-words font-medium">{assignment.allowedExtensions.map(extension => `.${extension}`).join('、')}</dd>
      </div>
      <div>
        <dt className="text-xs text-muted-foreground">大小上限</dt>
        <dd className="mt-1.5 font-medium">{assignment.maxSizeMb} MB</dd>
      </div>
    </dl>
    {assignment.description && <p className="mt-5 whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground">{assignment.description}</p>}
  </>;
}
