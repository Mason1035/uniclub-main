import { lazy, Suspense, useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import api from '@/lib/axios';
import { dismissPopup, hasDismissedPopup, type PopupAnnouncement } from '@/lib/announcementPopup';
import { PRELOADER_DONE } from '@/lib/preloader';
const AnnouncementPopup = lazy(() => import('./AnnouncementPopup'));

export default function GlobalAnnouncementPopup() {
  const { pathname } = useLocation();
  const admin = /^\/admin(?:\/|$)/i.test(pathname);
  const [notice, setNotice] = useState<PopupAnnouncement | null>(null);
  const query = useQuery({
    queryKey: ['announcements', 'popup'], enabled: !admin, retry: false,
    staleTime: 60000, refetchOnWindowFocus: true,
    queryFn: async ({ signal }) => (await api.get<{ success: true; announcement: PopupAnnouncement | null }>('/api/announcements/popup', { signal })).data,
  });
  useEffect(() => {
    const candidate = query.data?.announcement;
    if (admin || !candidate || hasDismissedPopup(candidate)) { setNotice(null); return; }
    const ready = () => {
      if (document.documentElement.hasAttribute('data-classhub-preloader') ||
          (window.__classhubPreloader && window.__classhubPreloader.state !== 'done') ||
          document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]')) return;
      if (!hasDismissedPopup(candidate)) setNotice(candidate);
      observer.disconnect();
    };
    // Wait for the existing entrance and any active modal; never race them.
    const observer = new MutationObserver(ready);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-state'] });
    window.addEventListener(PRELOADER_DONE, ready);
    const syncReadState = () => { if (hasDismissedPopup(candidate)) setNotice(null); };
    window.addEventListener('storage', syncReadState);
    ready();
    return () => { observer.disconnect(); window.removeEventListener(PRELOADER_DONE, ready); window.removeEventListener('storage', syncReadState); };
  }, [query.data, admin]);
  if (!notice) return null;
  return <Suspense fallback={null}><AnnouncementPopup notice={notice} open onClose={() => { dismissPopup(notice); setNotice(null); }}/></Suspense>;
}
