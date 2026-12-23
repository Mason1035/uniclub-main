import { useRef, useState } from 'react';
import { Bold, Eye, Heading2, Link2, List } from 'lucide-react';
import AnnouncementBody from './AnnouncementBody';

export default function AnnouncementEditor({ value, format, onChange, onFormatChange }: {
  value: string; format: 'plain' | 'markdown'; onChange(value: string): void; onFormatChange(value: 'plain' | 'markdown'): void;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const [preview, setPreview] = useState(false);
  const insert = (before: string, after: string, sample: string) => {
    const start = input.current?.selectionStart ?? value.length;
    const end = input.current?.selectionEnd ?? value.length;
    const selected = value.slice(start, end) || sample;
    const next = value.slice(0, start) + before + selected + after + value.slice(end);
    if (next.length > 4000) return;
    onChange(next); onFormatChange('markdown'); setPreview(false);
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(start + before.length, start + before.length + selected.length); });
  };
  return <div>
    <div className="announcement-editor">
      <div className="announcement-editor__tools" role="group" aria-label="公告格式工具">
        <button type="button" aria-label="加粗" title="加粗" onClick={() => insert('**', '**', '重要内容')}><Bold size={17}/></button>
        <button type="button" aria-label="插入小标题" title="小标题" onClick={() => insert('\n\n## ', '\n', '小标题')}><Heading2 size={18}/></button>
        <button type="button" aria-label="插入列表" title="列表" onClick={() => insert('\n- ', '\n', '列表内容')}><List size={18}/></button>
        <button type="button" aria-label="插入链接" title="插入链接后替换示例网址" onClick={() => insert('[', '](https://example.com)', '链接文字')}><Link2 size={17}/></button>
        <select aria-label="公告正文格式" value={format} onChange={event => onFormatChange(event.target.value as 'plain' | 'markdown')}>
          <option value="markdown">格式化正文</option><option value="plain">纯文本</option>
        </select>
        <button type="button" aria-pressed={preview} onClick={() => setPreview(current => !current)}><Eye size={16}/><span>{preview ? '继续编辑' : '预览正文'}</span></button>
      </div>
      {preview ? <div className="announcement-editor__preview"><AnnouncementBody body={value || '公告正文将在这里显示。'} format={format}/></div>
        : <textarea ref={input} aria-label="公告内容" value={value} maxLength={4000} onChange={event => onChange(event.target.value)} placeholder="写下想告诉大家的事，选中文字后可点击加粗。"/>}
    </div>
    <p className="mt-2 text-xs text-muted-foreground">支持加粗、小标题、列表和链接；粘贴的网址也可直接点击。{value.length}/4000</p>
  </div>;
}
