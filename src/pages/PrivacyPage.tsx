import { useEffect } from 'react';
import { Link, useLocation } from 'react-router-dom';
import InlineConsentSettings from '../components/privacy/InlineConsentSettings';
import PageShell from '../components/PageShell';
import PageHeading from '../components/PageHeading';
import './privacy.css';
import { useMindMarketDesign } from '../design/mindmarket/DesignContext';
import '../design/mindmarket/about.css';

export default function PrivacyPage() {
  const mindmarket = useMindMarketDesign();
  const { hash } = useLocation();
  useEffect(() => {
    if (hash === '#cookies') document.getElementById('cookies')?.scrollIntoView({ block: 'start' });
  }, [hash]);
  return <PageShell className={`reading-page privacy-page${mindmarket ? ' mm-privacy' : ''}`}>
    <PageHeading title="隐私与网站存储" description="了解 ClassHub 保存什么，以及哪些用途由你选择。"/>
    <div className="reading-body">
      <section><h2>关于 ClassHub</h2><p>ClassHub 是软件工程班级信息平台，用于班级通知、活动、资料与日常分享。首页、项目介绍、本说明及已发布的学习资源可直接浏览，游客也可预览和下载资源；上传、个人设置及其他成员页面与操作需要登录，后台按角色权限开放。</p></section>
      <section id="cookies"><h2>账号与必要存储</h2><p>登录时，网站使用仅由浏览器随请求发送的 HttpOnly Cookie，并在浏览器本地保存会话标识和基本账号资料。进入 AI 工作区后，网站会为工作区设置单独的登录 Cookie。退出成功后，当前浏览器会清除登录信息，此账号在所有设备上的登录会话都会失效。</p><p>网站还会使用 localStorage 和 sessionStorage 保存必要信息。你的存储选择保存在浏览器中，不含密码或 API Key。必要存储始终启用，可选统计由你另行授权。</p><p>关闭全站公告时，浏览器仅保存公告编号与提醒版本，避免同一条公告反复弹出，不记录阅读时间，也不上传阅读状态。清除浏览器存储后，或管理员再次提醒时，公告可能重新出现。</p></section>
      <section><h2>你可以选择的用途</h2><ul>
        <li><strong>偏好：</strong>在浏览器中记住{mindmarket ? '明亮/深色外观' : '深色星空外观'}、头像缓存、列表筛选与视图、返回页面的位置、当前账号的桌宠位置。关闭后仍可操作这些功能，但不把这些偏好写入浏览器持久存储。账号中的个人设置继续按原有功能保存。</li>
        <li><strong>资源使用统计：</strong>允许资源打开、预览与下载操作提交统计记录。现有统计关联登录账号，记录资源与操作时间，用于汇总次数；它不是匿名统计。关闭后仍可访问资源，也不会新增这些统计请求。</li>
      </ul><p>当前应用没有接入 Google Analytics、广告或营销追踪 SDK。选择“仅必要”会关闭上述两类可选用途，并清除已有的可选浏览器缓存；不会删除账号或已有的服务器业务记录。</p></section>
      <section><h2>第三方服务与内容</h2><p>成员使用文件上传与下载时可能连接腾讯云 COS；内容图片和 YouTube 缩略图可能来自外部地址。成员主动使用新闻问答时，问题、必要的当前新闻内容和有限对话历史会发送给 DeepSeek；查询最新进展时，检索关键词会发送给现有 NewsAPI 新闻检索服务。管理员主动使用 AI 助手时，输入也会发送给 DeepSeek。这些服务会接收完成请求所需的数据，外部站点有自己的隐私规则。网站字体由本站提供。</p></section>
      <section><h2>保存与调整</h2><p>localStorage 通常保留到你清除本站数据，sessionStorage 在对应浏览器会话结束后清除。桌面端可随时通过左下角“Cookie 设置”重新选择；手机和桌面均可通过本页的“调整存储偏好”设置；没有同意记录时，可选用途保持关闭。</p><p>服务器中的账号、已发布内容和业务记录按现有功能保存。新闻问答沿用现有聊天记录，按账号与新闻分别保存最近 100 条消息，便于继续追问；发送给 AI 的历史仅保留有限最近轮次。需要处理账号、内容或已有记录，请通过班级管理员联系网站维护者。</p></section>
      <InlineConsentSettings/>
      <Link className="text-link inline-flex min-h-11 items-center" to="/">返回公开首页 →</Link>
    </div>
  </PageShell>;
}
