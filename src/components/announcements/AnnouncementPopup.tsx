import { ArrowUpRight, Bell, Check } from 'lucide-react';
import { useRef } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { announcementHref, type PopupAnnouncement } from '@/lib/announcementPopup';
import AnnouncementBody from './AnnouncementBody';
import './announcements.css';

export default function AnnouncementPopup({ notice, open, onClose }: { notice: PopupAnnouncement; open: boolean; onClose(): void }) {
  const href = announcementHref(notice.link);
  const heading = useRef<HTMLHeadingElement>(null);
  return <Dialog open={open} onOpenChange={value => { if (!value) onClose(); }}>
    <DialogContent className="notice-window" onPointerDownOutside={event => event.preventDefault()}
      onOpenAutoFocus={event => { event.preventDefault(); heading.current?.focus({ preventScroll: true }); }}>
      <header className="notice-window__masthead">
        <span className="notice-window__label"><Bell size={17} aria-hidden="true"/>拾光三班 · 公告栏</span>
        <span className="notice-window__hello">有件事，想告诉你。</span>
        <svg className="notice-window__drawing" viewBox="0 0 130 100" fill="none" aria-hidden="true">
          <path d="m21 37 80-25-23 70-19-25-38-20Z" fill="#f5f1e4"/>
          <path d="m59 57 42-45-54 36m12 9-3 22 13-9" stroke="#2c2e2a" strokeWidth="2" strokeLinejoin="round"/>
          <path d="m15 78 8-9m-16-6 10-2m85 26 4 8m5-18 9 1" stroke="#2c2e2a" strokeWidth="2.5" strokeLinecap="round"/>
          <path d="m107 33 4 8 9 1-7 6 2 9-8-4-8 4 1-9-6-6 9-1 4-8Z" fill="#ff705d"/>
        </svg>
      </header>
      <div className="notice-window__content">
        <div className="notice-window__meta"><span data-level={notice.level}>{notice.level === 'urgent' ? '紧急通知' : notice.level === 'important' ? '重要公告' : '班级公告'}</span>
          <time dateTime={notice.publishedAt}>{new Date(notice.publishedAt).toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' })}</time>
        </div>
        <DialogTitle ref={heading} tabIndex={-1} className="notice-window__title">{notice.title}</DialogTitle>
        <DialogDescription className="sr-only">拾光三班全站公告，关闭后本条公告不再自动弹出。</DialogDescription>
        <div className="notice-window__reading" tabIndex={0} aria-label="公告正文" onClick={event => { if ((event.target as Element).closest('a[href]')) onClose(); }}>
          <AnnouncementBody body={notice.body} format={notice.bodyFormat}/>
        </div>
      </div>
      <footer className="notice-window__footer">
        <p>好消息，不用反复提醒。<span>关闭后记住本条公告的阅读状态</span></p>
        <div>{href && <a className="notice-window__link" href={href} target={href.startsWith('/') ? undefined : '_blank'} rel="noopener noreferrer" onClick={onClose}>相关链接<ArrowUpRight size={16} aria-hidden="true"/></a>}
          <button className="notice-window__confirm" type="button" onClick={onClose}><Check size={17} aria-hidden="true"/>知道啦</button></div>
      </footer>
    </DialogContent>
  </Dialog>;
}
