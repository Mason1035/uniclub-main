import ReactMarkdown from 'react-markdown';
import { Link } from 'react-router-dom';
import { announcementHref } from '@/lib/announcementPopup';
import './announcements.css';

type MarkdownNode = { type: string; value?: string; url?: string; children?: MarkdownNode[] };
// Bare URLs become links too, while code and existing Markdown links retain
// their exact contents. No raw HTML, images or remote embeds are rendered.
function remarkNoticeLinks() {
  return (tree: MarkdownNode) => {
    const visit = (node: MarkdownNode) => {
      if (!node.children || ['link', 'code', 'inlineCode'].includes(node.type)) return;
      node.children = node.children.flatMap(child => {
        if (child.type !== 'text' || !child.value) { visit(child); return [child]; }
        return child.value.split(/(https?:\/\/[^\s<>"'）。，；！？]+)/g).filter(Boolean).map(value =>
          /^https?:\/\//i.test(value) && announcementHref(value)
            ? { type: 'link', url: value, children: [{ type: 'text', value }] }
            : { type: 'text', value });
      });
    };
    visit(tree);
  };
}
export default function AnnouncementBody({ body, format = 'plain' }: { body: string; format?: 'plain' | 'markdown' }) {
  if (format === 'plain') return <div className="announcement-richtext announcement-richtext--plain">{body.split(/(https?:\/\/[^\s<>"'）。，；！？]+)/g).map((part, index) => {
    const href = announcementHref(part);
    return href ? <a key={index} href={href} target="_blank" rel="noopener noreferrer">{part}</a> : part;
  })}</div>;
  return <div className="announcement-richtext"><ReactMarkdown skipHtml
    allowedElements={['p', 'strong', 'em', 'h1', 'h2', 'h3', 'h4', 'ul', 'ol', 'li', 'blockquote', 'hr', 'code', 'pre', 'a', 'br']}
    remarkPlugins={[remarkNoticeLinks]} urlTransform={value => announcementHref(value) || ''}
    components={{
      h1: ({ children }) => <h3>{children}</h3>,
      h2: ({ children }) => <h3>{children}</h3>,
      a: ({ href, children }) => {
        const safe = announcementHref(href);
        if (!safe) return <span>{children}</span>;
        return safe.startsWith('/') ? <Link to={safe}>{children}</Link> : <a href={safe} target="_blank" rel="noopener noreferrer">{children}</a>;
      },
    }}>{body}</ReactMarkdown></div>;
}
