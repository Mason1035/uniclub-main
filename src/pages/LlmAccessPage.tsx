import { useEffect, useState } from 'react';
import { Link, Navigate } from 'react-router-dom';
import { useAuth } from '../context/authContextState';
import { authHeaders } from '../lib/session';

export default function LlmAccessPage() {
  const { user, loading } = useAuth();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!user || loading) return;
    const controller = new AbortController();
    setError('');
    void fetch('/api/llm/session', { method: 'POST', headers: authHeaders(), signal: controller.signal })
      .then(async response => {
        const result = await response.json();
        if (!response.ok) throw new Error(result.detail || '暂时无法进入工作区。');
        window.location.assign('/LLM/');
      }).catch(reason => { if (!controller.signal.aborted) setError(reason.message || '暂时无法进入工作区。'); });
    return () => controller.abort();
  }, [user, loading, attempt]);
  if (!loading && !user) return <Navigate to="/auth" state={{ from: '/llm-access' }} replace/>;
  return <main className="container mx-auto max-w-xl px-6 py-24 text-center">
    <p className="text-sm text-muted-foreground">拾光三班 / LLM WORKSPACE</p>
    <h1 className="my-6 text-4xl">班级 AI 工作区</h1>
    <p role={error ? 'alert' : 'status'}>{error || '正在验证班级身份，进入你的 AI 工作区…'}</p>
    {error && <button className="ed-button mt-6" onClick={() => setAttempt(value => value + 1)}>重试</button>}
    <p className="mt-6"><Link to="/">返回班级首页 ↗</Link></p>
  </main>;
}
