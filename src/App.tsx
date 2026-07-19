import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  CircleGauge,
  Clock3,
  Database,
  ExternalLink,
  Eye,
  EyeOff,
  FileKey2,
  FlaskConical,
  Gauge,
  Globe2,
  KeyRound,
  LayoutDashboard,
  LoaderCircle,
  LockKeyhole,
  Menu,
  MessageSquareText,
  MoreHorizontal,
  Network,
  PanelLeftClose,
  Play,
  Plus,
  RefreshCw,
  Search,
  Send,
  ServerCog,
  Settings2,
  ShieldCheck,
  Sparkles,
  Trash2,
  Unplug,
  Upload,
  WifiOff,
  X,
  XCircle,
  type LucideIcon,
} from "lucide-react";
import {
  FormEvent,
  ReactNode,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, getErrorMessage } from "./lib/api";
import type {
  ChatMessage,
  ChatResult,
  CollectionResult,
  CredentialImportEntry,
  CredentialRecord,
  CredentialStatus,
  ImportResult,
  OverviewData,
  ProbeResult,
  ProxyProtocol,
  ProxySettingsSummary,
  RouteKey,
  SourceRecord,
} from "./types/api";

const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const CHAT_REQUEST_MESSAGE_LIMIT = 49;
const CHAT_UI_HISTORY_LIMIT = 80;

const ROUTES: Array<{
  id: RouteKey;
  label: string;
  description: string;
  icon: LucideIcon;
}> = [
  { id: "overview", label: "总览", description: "运行状态", icon: LayoutDashboard },
  { id: "sources", label: "授权来源", description: "采集目标", icon: Globe2 },
  { id: "credentials", label: "凭据池", description: "筛选与探测", icon: KeyRound },
  { id: "models", label: "模型实验室", description: "接口能力", icon: FlaskConical },
  { id: "chat", label: "对话测试", description: "真实请求", icon: MessageSquareText },
  { id: "settings", label: "网络代理", description: "HTTP / SOCKS5", icon: Settings2 },
];

const STATUS_META: Record<
  CredentialStatus,
  { label: string; tone: "good" | "bad" | "warn" | "neutral" | "info"; icon: LucideIcon }
> = {
  unchecked: { label: "未检测", tone: "neutral", icon: Clock3 },
  usable: { label: "可用", tone: "good", icon: CheckCircle2 },
  auth_failed: { label: "认证失败", tone: "bad", icon: XCircle },
  rate_limited: { label: "请求受限", tone: "warn", icon: Clock3 },
  quota_exhausted: { label: "额度耗尽", tone: "warn", icon: CircleGauge },
  forbidden: { label: "禁止访问", tone: "bad", icon: ShieldCheck },
  unreachable: { label: "无法连接", tone: "neutral", icon: WifiOff },
};

function routeFromHash(): RouteKey {
  const value = window.location.hash.replace("#", "") as RouteKey;
  return ROUTES.some((route) => route.id === value) ? value : "overview";
}

function formatDate(value?: string | null): string {
  if (!value) return "尚未运行";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "时间未知";
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

function shortUrl(value: string): string {
  try {
    const url = new URL(value);
    return `${url.host}${url.pathname === "/" ? "" : url.pathname}`;
  } catch {
    return value;
  }
}

function getCredentialStatus(value?: string): CredentialStatus {
  if (value && value in STATUS_META) return value as CredentialStatus;
  return "unchecked";
}

type Toast = { id: number; message: string; tone: "success" | "error" | "info" };

export default function App() {
  const [route, setRouteState] = useState<RouteKey>(routeFromHash);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [sources, setSources] = useState<SourceRecord[]>([]);
  const [credentials, setCredentials] = useState<CredentialRecord[]>([]);
  const [overview, setOverview] = useState<OverviewData | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<Toast | null>(null);
  const [sourceModalOpen, setSourceModalOpen] = useState(false);
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<CredentialRecord | null>(null);
  const toastTimer = useRef<number | null>(null);
  const busyRef = useRef<string | null>(null);
  const mobileMenuButtonRef = useRef<HTMLButtonElement>(null);

  const notify = (message: string, tone: Toast["tone"] = "success") => {
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    setToast({ id: Date.now(), message, tone });
    toastTimer.current = window.setTimeout(() => setToast(null), 4200);
  };

  const loadData = async (showSkeleton = true) => {
    if (showSkeleton) setLoading(true);
    setLoadError(null);
    const [sourceResult, credentialResult, overviewResult] = await Promise.allSettled([
      api.getSources(),
      api.getCredentials(),
      api.getOverview(),
    ]);

    if (sourceResult.status === "fulfilled") setSources(sourceResult.value);
    if (credentialResult.status === "fulfilled") setCredentials(credentialResult.value);
    if (overviewResult.status === "fulfilled") setOverview(overviewResult.value);

    if (sourceResult.status === "rejected" && credentialResult.status === "rejected") {
      setLoadError(getErrorMessage(sourceResult.reason));
    }
    setLoading(false);
  };

  useEffect(() => {
    void loadData();
    const onHashChange = () => setRouteState(routeFromHash());
    window.addEventListener("hashchange", onHashChange);
    return () => {
      window.removeEventListener("hashchange", onHashChange);
      if (toastTimer.current) window.clearTimeout(toastTimer.current);
    };
  }, []);

  const setRoute = (next: RouteKey) => {
    window.location.hash = next;
    setRouteState(next);
    setDrawerOpen(false);
    window.setTimeout(() => document.querySelector<HTMLElement>("#main-content")?.focus(), 0);
  };

  const runAction = async <T,>(
    key: string,
    action: () => Promise<T>,
    successMessage: (value: T) => string,
  ): Promise<T | undefined> => {
    if (busyRef.current) {
      notify("已有操作正在进行，请稍候。", "info");
      return undefined;
    }
    busyRef.current = key;
    setBusy(key);
    try {
      const value = await action();
      notify(successMessage(value));
      await loadData(false);
      return value;
    } catch (error) {
      notify(getErrorMessage(error), "error");
      return undefined;
    } finally {
      if (busyRef.current === key) {
        busyRef.current = null;
        setBusy(null);
      }
    }
  };

  const createSource = async (input: { name: string; url: string; authorizationNote?: string }) => {
    const result = await runAction("create-source", () => api.createSource(input), () => "授权来源已添加。");
    if (result !== undefined) setSourceModalOpen(false);
  };

  const collect = async (sourceId?: string) => {
    const key = sourceId ? `collect-${sourceId}` : "collect-all";
    await runAction<CollectionResult>(
      key,
      () => (sourceId ? api.collectSource(sourceId) : api.collectAll()),
      (result) => `采集完成：发现 ${result.discovered} 条，入池 ${result.imported} 条。`,
    );
  };

  const importCredentials = async (entries: CredentialImportEntry[]) => {
    const result = await runAction<ImportResult>(
      "import",
      () => api.importCredentials({ entries, authorized: true }),
      (result) => `已导入 ${result.imported} 个凭据${result.duplicates ? `，跳过 ${result.duplicates} 个重复项` : ""}。`,
    );
    if (result !== undefined) setImportModalOpen(false);
  };

  const probe = async (ids?: string[]) => {
    await runAction<ProbeResult>(
      "probe",
      () => api.probeCredentials(ids),
      (result) => `检测完成：${result.usable} 个可用，${Math.max(0, result.checked - result.usable)} 个需要处理。`,
    );
  };

  const deleteCredential = async () => {
    if (!deleteTarget) return;
    const id = deleteTarget.id;
    const result = await runAction(
      `delete-${id}`,
      () => api.deleteCredential(id),
      () => "凭据已从本地凭据池移除。",
    );
    if (result !== undefined) setDeleteTarget(null);
  };

  const closeDrawer = useCallback(() => setDrawerOpen(false), []);

  const validCount = credentials.filter((item) => getCredentialStatus(item.status) === "usable").length;
  const uncheckedCount = credentials.filter(
    (item) => getCredentialStatus(item.status) === "unchecked",
  ).length;
  const allModels = useMemo(
    () => Array.from(new Set(credentials.flatMap((item) => item.models ?? []))).sort(),
    [credentials],
  );
  const avgLatency = useMemo(() => {
    const values = credentials
      .map((item) => item.latencyMs)
      .filter((value): value is number => typeof value === "number");
    return values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length) : null;
  }, [credentials]);

  const stats: Required<Pick<OverviewData, "sourceCount" | "credentialCount" | "validCount" | "uncheckedCount" | "modelCount">> & {
    averageLatencyMs: number | null;
  } = {
    sourceCount: overview?.sourceCount ?? sources.length,
    credentialCount: overview?.credentialCount ?? credentials.length,
    validCount: overview?.validCount ?? validCount,
    uncheckedCount: overview?.uncheckedCount ?? uncheckedCount,
    modelCount: overview?.modelCount ?? allModels.length,
    averageLatencyMs: overview?.averageLatencyMs ?? avgLatency,
  };

  const currentRoute = ROUTES.find((item) => item.id === route) ?? ROUTES[0];

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">跳到主要内容</a>
      <Sidebar route={route} onRoute={setRoute} sources={sources} credentials={credentials} />
      <MobileDrawer
        open={drawerOpen}
        onClose={closeDrawer}
        returnFocusRef={mobileMenuButtonRef}
        route={route}
        onRoute={setRoute}
      />

      <div className="app-column">
        <header className="topbar">
          <button
            ref={mobileMenuButtonRef}
            className="icon-button mobile-menu"
            type="button"
            onClick={() => setDrawerOpen(true)}
            aria-label="打开导航"
            aria-expanded={drawerOpen}
          >
            <Menu aria-hidden="true" />
          </button>
          <div className="topbar-route">
            <currentRoute.icon aria-hidden="true" />
            <span>{currentRoute.label}</span>
          </div>
          <div className="topbar-actions">
            <div className="local-status" title="所有密钥仅由本地服务处理">
              <ShieldCheck aria-hidden="true" />
              <span>本地保护</span>
            </div>
            <button
              className="icon-button"
              type="button"
              onClick={() => void loadData(false)}
              disabled={loading}
              aria-label="刷新全部数据"
            >
              <RefreshCw className={loading ? "spin" : ""} aria-hidden="true" />
            </button>
          </div>
        </header>

        <main id="main-content" className="main-content" tabIndex={-1}>
          {loading ? (
            <DashboardSkeleton />
          ) : loadError ? (
            <ErrorState message={loadError} onRetry={() => void loadData()} />
          ) : (
            <div className="view-enter" key={route}>
              {route === "overview" && (
                <OverviewView
                  sources={sources}
                  credentials={credentials}
                  stats={stats}
                  busy={busy}
                  onCollect={() => void collect()}
                  onNavigate={setRoute}
                  onImport={() => setImportModalOpen(true)}
                />
              )}
              {route === "sources" && (
                <SourcesView
                  sources={sources}
                  busy={busy}
                  onAdd={() => setSourceModalOpen(true)}
                  onCollect={(id) => void collect(id)}
                  onCollectAll={() => void collect()}
                />
              )}
              {route === "credentials" && (
                <CredentialsView
                  credentials={credentials}
                  allModels={allModels}
                  busy={busy}
                  onImport={() => setImportModalOpen(true)}
                  onProbe={(ids) => void probe(ids)}
                  onDelete={setDeleteTarget}
                />
              )}
              {route === "models" && (
                <ModelsView
                  credentials={credentials}
                  busy={busy}
                  onProbe={() => void probe()}
                  onNavigate={setRoute}
                />
              )}
              {route === "chat" && (
                <ChatView credentials={credentials} onNotify={notify} />
              )}
              {route === "settings" && (
                <ProxySettingsView onNotify={notify} />
              )}
            </div>
          )}
        </main>
      </div>

      {sourceModalOpen && (
        <AddSourceModal
          busy={busy === "create-source"}
          onClose={() => setSourceModalOpen(false)}
          onSubmit={createSource}
        />
      )}
      {importModalOpen && (
        <ImportModal
          busy={busy === "import"}
          onClose={() => setImportModalOpen(false)}
          onSubmit={importCredentials}
        />
      )}
      {deleteTarget && (
        <ConfirmDeleteModal
          credential={deleteTarget}
          busy={busy === `delete-${deleteTarget.id}`}
          onClose={() => setDeleteTarget(null)}
          onConfirm={() => void deleteCredential()}
        />
      )}

      <div className="toast-region" aria-live="polite" aria-atomic="true">
        {toast && <ToastItem toast={toast} onClose={() => setToast(null)} />}
      </div>
    </div>
  );
}

function Sidebar({
  route,
  onRoute,
  sources,
  credentials,
}: {
  route: RouteKey;
  onRoute: (route: RouteKey) => void;
  sources: SourceRecord[];
  credentials: CredentialRecord[];
}) {
  const valid = credentials.filter((item) => getCredentialStatus(item.status) === "usable").length;
  return (
    <aside className="sidebar" aria-label="主导航">
      <div className="brand">
        <div className="brand-mark" aria-hidden="true"><FileKey2 /></div>
        <div>
          <strong>KeyScope</strong>
          <span>Credential Console</span>
        </div>
      </div>
      <nav className="nav-list">
        {ROUTES.map((item) => {
          const Icon = item.icon;
          return (
            <button
              key={item.id}
              type="button"
              className={`nav-item ${route === item.id ? "active" : ""}`}
              onClick={() => onRoute(item.id)}
              aria-current={route === item.id ? "page" : undefined}
            >
              <Icon aria-hidden="true" />
              <span><strong>{item.label}</strong><small>{item.description}</small></span>
              <ArrowRight className="nav-arrow" aria-hidden="true" />
            </button>
          );
        })}
      </nav>
      <div className="sidebar-spacer" />
      <div className="sidebar-snapshot" aria-label="凭据池摘要">
        <div><span>授权来源</span><strong>{sources.length}</strong></div>
        <div><span>可用凭据</span><strong className="accent-text">{valid}</strong></div>
      </div>
      <div className="privacy-note">
        <ShieldCheck aria-hidden="true" />
        <p><strong>完整凭据加密保存</strong><span>界面仅显示掩码与指纹</span></p>
      </div>
    </aside>
  );
}

function MobileDrawer({
  open,
  onClose,
  returnFocusRef,
  route,
  onRoute,
}: {
  open: boolean;
  onClose: () => void;
  returnFocusRef: { readonly current: HTMLButtonElement | null };
  route: RouteKey;
  onRoute: (route: RouteKey) => void;
}) {
  const drawerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const previous = returnFocusRef.current ?? document.activeElement as HTMLElement | null;
    drawerRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== "Tab" || !drawerRef.current) return;
      const focusable = [...drawerRef.current.querySelectorAll<HTMLElement>(
        'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      )];
      if (!focusable.length) {
        event.preventDefault();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === first || !drawerRef.current.contains(document.activeElement))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !drawerRef.current.contains(document.activeElement))) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    document.body.classList.add("no-scroll");
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.body.classList.remove("no-scroll");
      previous?.focus();
    };
  }, [open, onClose, returnFocusRef]);
  if (!open) return null;
  return (
    <div className="drawer-layer">
      <button className="drawer-scrim" type="button" onClick={onClose} aria-label="关闭导航" />
      <div className="mobile-drawer" ref={drawerRef} role="dialog" aria-modal="true" aria-label="导航菜单">
        <div className="drawer-header">
          <div className="brand compact">
            <div className="brand-mark" aria-hidden="true"><FileKey2 /></div>
            <strong>KeyScope</strong>
          </div>
          <button className="icon-button" type="button" onClick={onClose} aria-label="关闭导航"><X /></button>
        </div>
        <nav className="nav-list">
          {ROUTES.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`nav-item ${route === item.id ? "active" : ""}`}
              onClick={() => onRoute(item.id)}
              aria-current={route === item.id ? "page" : undefined}
            >
              <item.icon aria-hidden="true" />
              <span><strong>{item.label}</strong><small>{item.description}</small></span>
              <ArrowRight className="nav-arrow" aria-hidden="true" />
            </button>
          ))}
        </nav>
      </div>
    </div>
  );
}

function PageHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description: string;
  actions?: ReactNode;
}) {
  return (
    <div className="page-header">
      <div><h1>{title}</h1><p>{description}</p></div>
      {actions && <div className="page-actions">{actions}</div>}
    </div>
  );
}

function OverviewView({
  sources,
  credentials,
  stats,
  busy,
  onCollect,
  onNavigate,
  onImport,
}: {
  sources: SourceRecord[];
  credentials: CredentialRecord[];
  stats: {
    sourceCount: number;
    credentialCount: number;
    validCount: number;
    uncheckedCount: number;
    modelCount: number;
    averageLatencyMs: number | null;
  };
  busy: string | null;
  onCollect: () => void;
  onNavigate: (route: RouteKey) => void;
  onImport: () => void;
}) {
  const recent = [...credentials]
    .sort((a, b) => new Date(b.lastCheckedAt ?? b.createdAt ?? 0).getTime() - new Date(a.lastCheckedAt ?? a.createdAt ?? 0).getTime())
    .slice(0, 5);
  const validRate = stats.credentialCount
    ? Math.round((stats.validCount / stats.credentialCount) * 100)
    : 0;

  return (
    <>
      <PageHeader
        title="运行总览"
        description="集中查看授权采集、凭据健康度与 OpenAI 兼容模型覆盖。"
        actions={
          <>
            <button className="button secondary" type="button" onClick={onImport}><Upload />手动导入</button>
            <button className="button primary" type="button" onClick={onCollect} disabled={busy === "collect-all"}>
              {busy === "collect-all" ? <LoaderCircle className="spin" /> : <Play />}
              运行全部采集
            </button>
          </>
        }
      />

      <section className="metric-strip" aria-label="关键指标">
        <Metric icon={Globe2} label="授权来源" value={stats.sourceCount} />
        <Metric icon={KeyRound} label="凭据总数" value={stats.credentialCount} />
        <Metric icon={ShieldCheck} label="可用凭据" value={stats.validCount} tone="good" />
        <Metric icon={Clock3} label="待检测" value={stats.uncheckedCount} tone="warn" />
        <Metric icon={Bot} label="模型覆盖" value={stats.modelCount} />
        <Metric icon={Gauge} label="平均延迟" value={stats.averageLatencyMs == null ? "-" : `${stats.averageLatencyMs} ms`} />
      </section>

      <div className="overview-grid">
        <section className="panel health-panel">
          <div className="panel-heading"><div><h2>凭据健康度</h2><p>最近一次探测结果</p></div><button className="text-button" type="button" onClick={() => onNavigate("credentials")}>查看凭据池<ArrowRight /></button></div>
          <div className="health-content">
            <div className="health-ring" style={{ "--health-value": `${validRate * 3.6}deg` } as React.CSSProperties} aria-label={`可用率 ${validRate}%`}>
              <div><strong>{validRate}%</strong><span>可用率</span></div>
            </div>
            <div className="health-breakdown">
              <StatusCount label="可用" value={stats.validCount} tone="good" />
              <StatusCount label="待检测" value={stats.uncheckedCount} tone="warn" />
              <StatusCount label="不可用或异常" value={Math.max(0, stats.credentialCount - stats.validCount - stats.uncheckedCount)} tone="bad" />
            </div>
          </div>
        </section>

        <section className="panel quick-panel">
          <div className="panel-heading"><div><h2>操作台</h2><p>推荐的下一步</p></div><CircleGauge aria-hidden="true" /></div>
          <div className="quick-actions">
            <button type="button" onClick={() => onNavigate("sources")}><span><Globe2 /><b>维护授权来源</b></span><small>{sources.length ? `${sources.length} 个来源已配置` : "添加首个公开分享页"}</small><ArrowRight /></button>
            <button type="button" onClick={() => onNavigate("models")}><span><FlaskConical /><b>运行模型探测</b></span><small>识别 /v1/models 与响应延迟</small><ArrowRight /></button>
            <button type="button" onClick={() => onNavigate("chat")}><span><MessageSquareText /><b>发起对话测试</b></span><small>使用已验证凭据发送真实请求</small><ArrowRight /></button>
          </div>
        </section>

        <section className="panel recent-panel">
          <div className="panel-heading"><div><h2>最近检测</h2><p>按更新时间排列</p></div><Activity aria-hidden="true" /></div>
          {recent.length ? (
            <div className="compact-list">
              {recent.map((credential) => (
                <div className="compact-row" key={credential.id}>
                  <StatusBadge status={credential.status} iconOnly />
                  <div className="compact-main"><code>{credential.masked}</code><span>{shortUrl(credential.baseUrl)}</span></div>
                  <div className="compact-meta"><strong>{credential.latencyMs ? `${credential.latencyMs} ms` : "-"}</strong><span>{formatDate(credential.lastCheckedAt)}</span></div>
                </div>
              ))}
            </div>
          ) : (
            <EmptyState compact icon={KeyRound} title="还没有凭据" description="先添加授权来源或手动导入凭据。" action={<button className="button secondary" type="button" onClick={onImport}><Plus />导入凭据</button>} />
          )}
        </section>

        <section className="panel source-panel">
          <div className="panel-heading"><div><h2>来源状态</h2><p>最近采集结果</p></div><button className="text-button" type="button" onClick={() => onNavigate("sources")}>全部来源<ArrowRight /></button></div>
          {sources.length ? (
            <div className="source-summary-list">
              {sources.slice(0, 4).map((source) => (
                <div key={source.id} className="source-summary-row">
                  <div className="source-favicon" aria-hidden="true"><Globe2 /></div>
                  <div><strong>{source.name}</strong><span>{shortUrl(source.url)}</span></div>
                  <div><strong>{source.importedCount ?? 0}</strong><span>已入池</span></div>
                </div>
              ))}
            </div>
          ) : (
            <EmptyState compact icon={Globe2} title="未配置来源" description="仅添加你确认有权采集的公开页面。" action={<button className="button secondary" type="button" onClick={() => onNavigate("sources")}><Plus />添加来源</button>} />
          )}
        </section>
      </div>
    </>
  );
}

function Metric({ icon: Icon, label, value, tone }: { icon: LucideIcon; label: string; value: number | string; tone?: "good" | "warn" }) {
  return (
    <div className={`metric ${tone ?? ""}`}>
      <div className="metric-icon"><Icon aria-hidden="true" /></div>
      <div><span>{label}</span><strong>{value}</strong></div>
    </div>
  );
}

function StatusCount({ label, value, tone }: { label: string; value: number; tone: string }) {
  return <div className="status-count"><span className={`semantic-mark ${tone}`} aria-hidden="true" /><span>{label}</span><strong>{value}</strong></div>;
}

function SourcesView({
  sources,
  busy,
  onAdd,
  onCollect,
  onCollectAll,
}: {
  sources: SourceRecord[];
  busy: string | null;
  onAdd: () => void;
  onCollect: (id: string) => void;
  onCollectAll: () => void;
}) {
  return (
    <>
      <PageHeader
        title="授权来源"
        description="只维护明确允许访问的公开分享页，采集任务会保留来源与运行记录。"
        actions={
          <>
            <button className="button secondary" type="button" onClick={onAdd}><Plus />添加来源</button>
            <button className="button primary" type="button" onClick={onCollectAll} disabled={!sources.length || busy === "collect-all"}>
              {busy === "collect-all" ? <LoaderCircle className="spin" /> : <Play />}
              全部运行
            </button>
          </>
        }
      />
      <div className="notice-bar" role="note"><ShieldCheck aria-hidden="true" /><div><strong>授权边界</strong><span>仅采集页面公开展示、且明确允许再分发或测试的 API 凭据信息。系统不会绕过登录、权限控制或反爬机制。</span></div></div>

      {sources.length ? (
        <section className="source-grid" aria-label="授权来源列表">
          {sources.map((source) => {
            const isRunning = busy === `collect-${source.id}` || source.status === "running";
            return (
              <article className="source-card" key={source.id}>
                <div className="source-card-top">
                  <div className="source-title"><div className="source-favicon"><Globe2 /></div><div><h2>{source.name}</h2><a href={source.url} target="_blank" rel="noreferrer">{shortUrl(source.url)}<ExternalLink /></a></div></div>
                  <span className={`source-state ${source.enabled ? "enabled" : "disabled"}`}>{source.enabled ? "已启用" : "已停用"}</span>
                </div>
                <dl className="source-stats">
                  <div><dt>发现条目</dt><dd>{source.discoveredCount ?? 0}</dd></div>
                  <div><dt>已入池</dt><dd>{source.importedCount ?? 0}</dd></div>
                  <div><dt>最近采集</dt><dd>{formatDate(source.lastCollectedAt)}</dd></div>
                </dl>
                {source.lastError && <div className="inline-error"><AlertTriangle />{source.lastError}</div>}
                <div className="source-card-footer">
                  <span><Clock3 />创建于 {formatDate(source.createdAt)}</span>
                  <button className="button compact secondary" type="button" disabled={!source.enabled || isRunning} onClick={() => onCollect(source.id)}>
                    {isRunning ? <LoaderCircle className="spin" /> : <Play />}{isRunning ? "采集中" : "运行采集"}
                  </button>
                </div>
              </article>
            );
          })}
          <button className="source-add-card" type="button" onClick={onAdd}><Plus /><strong>添加授权来源</strong><span>论坛帖子、公开分享页或可访问列表</span></button>
        </section>
      ) : (
        <EmptyState icon={Globe2} title="还没有授权来源" description="添加一个你有权访问的公开页面，KeyScope 才能开始定向采集。" action={<button className="button primary" type="button" onClick={onAdd}><Plus />添加首个来源</button>} />
      )}
    </>
  );
}

function CredentialsView({
  credentials,
  allModels,
  busy,
  onImport,
  onProbe,
  onDelete,
}: {
  credentials: CredentialRecord[];
  allModels: string[];
  busy: string | null;
  onImport: () => void;
  onProbe: (ids?: string[]) => void;
  onDelete: (credential: CredentialRecord) => void;
}) {
  const [search, setSearch] = useState("");
  const deferredSearch = useDeferredValue(search);
  const [status, setStatus] = useState<"all" | CredentialStatus>("all");
  const [model, setModel] = useState("all");
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const filtered = useMemo(() => {
    const query = deferredSearch.trim().toLowerCase();
    return credentials.filter((item) => {
      const itemStatus = getCredentialStatus(item.status);
      const matchesSearch = !query || [item.masked, item.fingerprint, item.baseUrl, item.sourceName, ...(item.models ?? [])]
        .filter(Boolean).some((value) => String(value).toLowerCase().includes(query));
      return matchesSearch && (status === "all" || itemStatus === status) && (model === "all" || item.models?.includes(model));
    });
  }, [credentials, deferredSearch, status, model]);

  useEffect(() => {
    setSelected((current) => new Set([...current].filter((id) => credentials.some((item) => item.id === id))));
  }, [credentials]);

  const allSelected = filtered.length > 0 && filtered.every((item) => selected.has(item.id));
  const toggleAll = () => {
    setSelected((current) => {
      const next = new Set(current);
      filtered.forEach((item) => allSelected ? next.delete(item.id) : next.add(item.id));
      return next;
    });
  };
  const toggle = (id: string) => setSelected((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  return (
    <>
      <PageHeader
        title="凭据池"
        description="凭据仅以掩码和指纹展示，可按状态、模型与接口地址快速筛选。"
        actions={
          <>
            <button className="button secondary" type="button" onClick={onImport}><Upload />导入凭据</button>
            <button className="button primary" type="button" onClick={() => onProbe(selected.size ? [...selected] : undefined)} disabled={!credentials.length || busy === "probe"}>
              {busy === "probe" ? <LoaderCircle className="spin" /> : <FlaskConical />}
              {selected.size ? `检测所选 (${selected.size})` : "一键全部检测"}
            </button>
          </>
        }
      />
      <section className="toolbar" aria-label="凭据筛选">
        <label className="search-control"><Search aria-hidden="true" /><span className="sr-only">搜索凭据</span><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="搜索掩码、指纹、Base URL 或模型" /></label>
        <label className="select-control"><span>状态</span><select value={status} onChange={(event) => setStatus(event.target.value as "all" | CredentialStatus)}><option value="all">全部状态</option><option value="usable">可用</option><option value="auth_failed">认证失败</option><option value="rate_limited">请求受限</option><option value="quota_exhausted">额度耗尽</option><option value="forbidden">禁止访问</option><option value="unreachable">无法连接</option><option value="unchecked">未检测</option></select><ChevronDown aria-hidden="true" /></label>
        <label className="select-control wide"><span>模型</span><select value={model} onChange={(event) => setModel(event.target.value)}><option value="all">全部模型</option>{allModels.map((item) => <option key={item} value={item}>{item}</option>)}</select><ChevronDown aria-hidden="true" /></label>
        <span className="result-count">{filtered.length} / {credentials.length} 条</span>
      </section>

      {credentials.length ? filtered.length ? (
        <section className="credential-table-wrap" aria-label="凭据列表">
          <div className="credential-table-head">
            <label className="check-control"><input type="checkbox" checked={allSelected} onChange={toggleAll} aria-label="选择筛选结果中的全部凭据" /><span /></label>
            <span>凭据与接口</span><span>状态</span><span>模型能力</span><span>延迟</span><span>最近检测</span><span className="sr-only">操作</span>
          </div>
          <div className="credential-table-body">
            {filtered.map((credential) => (
              <article className="credential-row" key={credential.id}>
                <label className="check-control"><input type="checkbox" checked={selected.has(credential.id)} onChange={() => toggle(credential.id)} aria-label={`选择凭据 ${credential.masked}`} /><span /></label>
                <div className="credential-identity"><code>{credential.masked}</code><span title={credential.baseUrl}>{shortUrl(credential.baseUrl)}</span><small>FP {credential.fingerprint}</small></div>
                <div data-label="状态"><StatusBadge status={credential.status} />{credential.failureReason && <small className="failure-text" title={credential.failureReason}>{credential.failureReason}</small>}</div>
                <div className="model-chips" data-label="模型能力">{credential.models?.length ? <>{credential.models.slice(0, 3).map((item) => <span key={item}>{item}</span>)}{credential.models.length > 3 && <span title={credential.models.slice(3).join(", ")}>+{credential.models.length - 3}</span>}</> : <em>尚未识别</em>}</div>
                <div className="latency" data-label="延迟"><Gauge />{credential.latencyMs != null ? `${credential.latencyMs} ms` : "-"}</div>
                <div className="checked-at" data-label="最近检测"><strong>{formatDate(credential.lastCheckedAt)}</strong><span>{credential.sourceName ?? "手动导入"}</span></div>
                <button className="icon-button danger-ghost" type="button" onClick={() => onDelete(credential)} aria-label={`删除凭据 ${credential.masked}`} title="删除凭据"><Trash2 /></button>
              </article>
            ))}
          </div>
        </section>
      ) : (
        <EmptyState icon={Search} title="没有匹配结果" description="调整状态、模型或搜索条件后再试。" action={<button className="button secondary" type="button" onClick={() => { setSearch(""); setStatus("all"); setModel("all"); }}>清除筛选</button>} />
      ) : (
        <EmptyState icon={KeyRound} title="凭据池为空" description="手动导入你有权测试的接口凭据，或先从授权来源运行采集。" action={<button className="button primary" type="button" onClick={onImport}><Upload />导入凭据</button>} />
      )}
    </>
  );
}

function StatusBadge({ status, iconOnly = false }: { status?: CredentialStatus; iconOnly?: boolean }) {
  const meta = STATUS_META[getCredentialStatus(status)];
  const Icon = meta.icon;
  return (
    <span className={`status-badge ${meta.tone} ${iconOnly ? "icon-only" : ""}`} title={iconOnly ? meta.label : undefined}>
      <Icon aria-hidden="true" />
      {iconOnly ? <span className="sr-only">{meta.label}</span> : meta.label}
    </span>
  );
}

function ModelsView({
  credentials,
  busy,
  onProbe,
  onNavigate,
}: {
  credentials: CredentialRecord[];
  busy: string | null;
  onProbe: () => void;
  onNavigate: (route: RouteKey) => void;
}) {
  const modelStats = useMemo(() => {
    const map = new Map<string, { credentials: number; latencies: number[]; endpoints: Set<string> }>();
    credentials.filter((item) => getCredentialStatus(item.status) === "usable").forEach((credential) => {
      credential.models?.forEach((model) => {
        const item = map.get(model) ?? { credentials: 0, latencies: [], endpoints: new Set<string>() };
        item.credentials += 1;
        item.endpoints.add(credential.baseUrl);
        if (credential.latencyMs != null) item.latencies.push(credential.latencyMs);
        map.set(model, item);
      });
    });
    return [...map.entries()].map(([name, item]) => ({
      name,
      credentials: item.credentials,
      endpoints: item.endpoints.size,
      latency: item.latencies.length ? Math.round(item.latencies.reduce((a, b) => a + b, 0) / item.latencies.length) : null,
    })).sort((a, b) => b.credentials - a.credentials || a.name.localeCompare(b.name));
  }, [credentials]);
  const compatible = credentials.filter((item) => getCredentialStatus(item.status) === "usable").length;

  return (
    <>
      <PageHeader
        title="模型实验室"
        description="批量访问 OpenAI 兼容的模型列表接口，记录模型覆盖与响应延迟。"
        actions={<button className="button primary" type="button" onClick={onProbe} disabled={!credentials.length || busy === "probe"}>{busy === "probe" ? <LoaderCircle className="spin" /> : <FlaskConical />}一键批量探测</button>}
      />
      <div className="lab-banner">
        <div className="lab-visual"><Network aria-hidden="true" /></div>
        <div><h2>兼容性探测</h2><p>仅请求模型目录并记录响应延迟，不产生模型生成 token；对话请求需在测试页另行触发。</p></div>
        <dl><div><dt>可用接口</dt><dd>{compatible}</dd></div><div><dt>模型种类</dt><dd>{modelStats.length}</dd></div><div><dt>待检测</dt><dd>{credentials.filter((item) => getCredentialStatus(item.status) === "unchecked").length}</dd></div></dl>
      </div>

      {modelStats.length ? (
        <section className="model-catalog">
          <div className="section-heading"><div><h2>已发现模型</h2><p>按可用凭据数量排序</p></div><span>{modelStats.length} 个模型</span></div>
          <div className="model-list">
            {modelStats.map((model) => (
              <article className="model-row" key={model.name}>
                <div className="model-symbol"><Bot /></div>
                <div className="model-name"><code>{model.name}</code><span>{model.endpoints} 个兼容端点</span></div>
                <div className="model-stat"><span>可用凭据</span><strong>{model.credentials}</strong></div>
                <div className="model-stat"><span>平均延迟</span><strong>{model.latency == null ? "-" : `${model.latency} ms`}</strong></div>
                <button className="button compact secondary" type="button" onClick={() => onNavigate("chat")}><MessageSquareText />对话测试</button>
              </article>
            ))}
          </div>
        </section>
      ) : (
        <EmptyState icon={FlaskConical} title="还没有模型结果" description="导入凭据后运行批量探测，可用模型会在这里聚合显示。" action={<button className="button primary" type="button" onClick={onProbe} disabled={!credentials.length}><Play />开始探测</button>} />
      )}
    </>
  );
}

function ChatView({ credentials, onNotify }: { credentials: CredentialRecord[]; onNotify: (message: string, tone?: Toast["tone"]) => void }) {
  const available = useMemo(
    () => credentials.filter((item) => getCredentialStatus(item.status) === "usable" && item.models?.length),
    [credentials],
  );
  const [credentialId, setCredentialId] = useState(available[0]?.id ?? "");
  const selectedCredential = available.find((item) => item.id === credentialId) ?? available[0];
  const [model, setModel] = useState(selectedCredential?.models?.[0] ?? "");
  const [input, setInput] = useState("");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [sending, setSending] = useState(false);
  const [lastResult, setLastResult] = useState<ChatResult | null>(null);
  const threadEnd = useRef<HTMLDivElement>(null);
  const sendingRef = useRef(false);

  const clearConversation = () => {
    setMessages([]);
    setLastResult(null);
    setInput("");
  };

  const changeCredential = (nextId: string) => {
    const nextCredential = available.find((item) => item.id === nextId);
    setCredentialId(nextId);
    setModel(nextCredential?.models[0] ?? "");
    clearConversation();
  };

  const changeModel = (nextModel: string) => {
    setModel(nextModel);
    clearConversation();
  };

  useEffect(() => {
    if (!selectedCredential) return;
    if (!selectedCredential.models.includes(model)) {
      setModel(selectedCredential.models[0] ?? "");
      setMessages([]);
      setLastResult(null);
    }
  }, [selectedCredential, model]);

  useEffect(() => {
    threadEnd.current?.scrollIntoView({ block: "nearest" });
  }, [messages]);

  const send = async (event: FormEvent) => {
    event.preventDefault();
    const content = input.trim();
    if (!content || !selectedCredential || !model || sendingRef.current) return;
    sendingRef.current = true;
    const userMessage: ChatMessage = { id: `user-${Date.now()}`, role: "user", content };
    const history = [...messages, userMessage].slice(-CHAT_UI_HISTORY_LIMIT);
    const requestHistory = history.slice(-CHAT_REQUEST_MESSAGE_LIMIT);
    setMessages(history);
    setInput("");
    setSending(true);
    try {
      const result = await api.chat({
        credentialId: selectedCredential.id,
        model,
        messages: requestHistory.map(({ role, content: messageContent }) => ({ role, content: messageContent })),
      });
      setLastResult(result);
      setMessages((current) => [
        ...current,
        { id: `assistant-${Date.now()}`, role: "assistant" as const, content: result.content },
      ].slice(-CHAT_UI_HISTORY_LIMIT));
    } catch (error) {
      onNotify(getErrorMessage(error), "error");
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  return (
    <>
      <PageHeader title="对话测试" description="选择已验证凭据与模型，发送一次真实的 OpenAI 格式对话请求。" />
      {available.length ? (
        <div className="chat-layout">
          <aside className="chat-config" aria-label="对话配置">
            <div className="config-heading"><ServerCog /><div><h2>请求配置</h2><p>使用可用凭据</p></div></div>
            <label className="field"><span>凭据</span><div className="field-select"><select value={selectedCredential?.id ?? ""} onChange={(event) => changeCredential(event.target.value)} disabled={sending}>{available.map((item) => <option value={item.id} key={item.id}>{item.masked} · {shortUrl(item.baseUrl)}</option>)}</select><ChevronDown /></div></label>
            <label className="field"><span>模型</span><div className="field-select"><select value={model} onChange={(event) => changeModel(event.target.value)} disabled={sending}>{selectedCredential?.models.map((item) => <option value={item} key={item}>{item}</option>)}</select><ChevronDown /></div></label>
            {selectedCredential && <div className="endpoint-card"><span>Base URL</span><code>{selectedCredential.baseUrl}</code><dl><div><dt>状态</dt><dd><StatusBadge status={selectedCredential.status} /></dd></div><div><dt>最近延迟</dt><dd>{selectedCredential.latencyMs == null ? "-" : `${selectedCredential.latencyMs} ms`}</dd></div></dl></div>}
            <div className="config-note"><ShieldCheck /><p>完整凭据由本地后端注入，请求与响应不会写入浏览器存储。</p></div>
          </aside>
          <section className="chat-panel" aria-label="对话测试区">
            <div className="chat-toolbar">
              <div><Bot /><span>{model}</span></div>
              <div className="chat-toolbar-actions">
                {lastResult && <div className="chat-metrics"><span><Clock3 />{lastResult.latencyMs ?? "-"} ms</span>{lastResult.usage?.totalTokens != null && <span>{lastResult.usage.totalTokens} tokens</span>}</div>}
                <button className="chat-clear-button" type="button" onClick={clearConversation} disabled={sending || !messages.length} aria-label="清空当前对话"><Trash2 />清空会话</button>
              </div>
            </div>
            <div className="message-thread" aria-live="polite">
              {!messages.length ? <div className="chat-empty"><div><MessageSquareText /></div><h2>验证一次真实对话</h2><p>发送简短问题，检查模型响应内容、延迟和 token 使用情况。</p><div className="prompt-suggestions">{["用一句话介绍你自己", "返回当前模型名称", "只回复：接口可用"].map((prompt) => <button type="button" key={prompt} onClick={() => setInput(prompt)}>{prompt}<ArrowRight /></button>)}</div></div> : messages.map((message) => <div className={`message ${message.role}`} key={message.id}><div className="message-role">{message.role === "user" ? <KeyRound /> : <Bot />}</div><div><span>{message.role === "user" ? "你" : "模型"}</span><p>{message.content}</p></div></div>)}
              {sending && <div className="message assistant pending"><div className="message-role"><Bot /></div><div><span>模型</span><p><LoaderCircle className="spin" />正在等待响应...</p></div></div>}
              <div ref={threadEnd} />
            </div>
            <form className="composer" onSubmit={send}>
              <label htmlFor="chat-input" className="sr-only">对话内容</label>
              <textarea id="chat-input" value={input} onChange={(event) => setInput(event.target.value)} placeholder="输入测试内容，Ctrl + Enter 发送" rows={3} onKeyDown={(event) => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) event.currentTarget.form?.requestSubmit(); }} />
              <div><span>请求将发送到 {shortUrl(selectedCredential?.baseUrl ?? "")}</span><button className="button primary" type="submit" disabled={!input.trim() || sending}>{sending ? <LoaderCircle className="spin" /> : <Send />}{sending ? "发送中" : "发送测试"}</button></div>
            </form>
          </section>
        </div>
      ) : (
        <EmptyState icon={MessageSquareText} title="没有可用于对话的凭据" description="先在凭据池完成探测，并确认至少一个凭据可用且已识别模型。" action={<a className="button primary" href="#credentials"><FlaskConical />前往凭据池</a>} />
      )}
    </>
  );
}

type ProxyRouteSelection = "direct" | ProxyProtocol;
type ProxyFormErrors = Partial<Record<"host" | "port" | "authentication", string>>;

const PROXY_DEFAULT_PORTS: Record<ProxyProtocol, string> = {
  http: "8080",
  socks5: "1080",
};

function ProxySettingsView({ onNotify }: { onNotify: (message: string, tone?: Toast["tone"]) => void }) {
  const [summary, setSummary] = useState<ProxySettingsSummary | null>(null);
  const [route, setRoute] = useState<ProxyRouteSelection>("direct");
  const [enabled, setEnabled] = useState(false);
  const [host, setHost] = useState("");
  const [port, setPort] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [clearAuthentication, setClearAuthentication] = useState(false);
  const [errors, setErrors] = useState<ProxyFormErrors>({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [actionMessage, setActionMessage] = useState("");
  const [busy, setBusy] = useState<"save" | "delete" | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const busyRef = useRef(false);
  const hostRef = useRef<HTMLInputElement>(null);
  const portRef = useRef<HTMLInputElement>(null);
  const usernameRef = useRef<HTMLInputElement>(null);

  const applySummary = useCallback((next: ProxySettingsSummary) => {
    setSummary(next);
    setRoute(next.configured && next.enabled && next.protocol ? next.protocol : "direct");
    setEnabled(next.enabled);
    setHost(next.host ?? "");
    setPort(next.port == null ? "" : String(next.port));
    setUsername("");
    setPassword("");
    setClearAuthentication(false);
    setErrors({});
  }, []);

  const loadSettings = useCallback(async () => {
    setLoading(true);
    setLoadError("");
    try {
      applySummary(await api.getProxySettings());
    } catch (error) {
      setLoadError(getErrorMessage(error));
    } finally {
      setLoading(false);
    }
  }, [applySummary]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  const selectRoute = (next: ProxyRouteSelection) => {
    if (busyRef.current) return;
    const previous = route;
    setRoute(next);
    setErrors({});
    setActionError("");
    if (next === "direct") {
      setEnabled(false);
      return;
    }
    if (previous === "direct") setEnabled(true);
    if (
      !port ||
      (previous === "http" && port === PROXY_DEFAULT_PORTS.http) ||
      (previous === "socks5" && port === PROXY_DEFAULT_PORTS.socks5)
    ) {
      setPort(PROXY_DEFAULT_PORTS[next]);
    }
  };

  const hostError = (value = host): string => {
    const normalized = value.trim();
    if (!normalized) return "请输入代理服务器主机名或 IP 地址。";
    if (/^[a-z][a-z\d+.-]*:\/\//i.test(normalized)) return "这里只填写主机名或 IP，不要包含协议。";
    if (/[\s/?#]/.test(normalized)) return "主机不能包含空格、路径、查询参数或片段。";
    if (normalized.length > 253) return "主机名过长，请检查后重试。";
    return "";
  };

  const portError = (value = port): string => {
    if (!/^\d+$/.test(value.trim())) return "端口必须是 1–65535 之间的整数。";
    const numeric = Number(value);
    return Number.isInteger(numeric) && numeric >= 1 && numeric <= 65535
      ? ""
      : "端口必须是 1–65535 之间的整数。";
  };

  const authenticationError = (): string => {
    if (clearAuthentication && (username || password)) return "清除认证时不能同时填写新认证信息。";
    if (Boolean(username.trim()) !== Boolean(password)) return "更新代理认证时，用户名和密码必须同时填写。";
    return "";
  };

  const validate = (): ProxyFormErrors => {
    if (route === "direct") return {};
    const next: ProxyFormErrors = {
      host: hostError(),
      port: portError(),
      authentication: authenticationError(),
    };
    Object.keys(next).forEach((key) => {
      if (!next[key as keyof ProxyFormErrors]) delete next[key as keyof ProxyFormErrors];
    });
    return next;
  };

  const focusFirstError = (next: ProxyFormErrors) => {
    window.setTimeout(() => {
      if (next.host) hostRef.current?.focus();
      else if (next.port) portRef.current?.focus();
      else if (next.authentication) usernameRef.current?.focus();
    }, 0);
  };

  const refreshAfterMutation = async () => {
    const fresh = await api.getProxySettings();
    applySummary(fresh);
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (busyRef.current) return;
    const nextErrors = validate();
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length) {
      setActionMessage("");
      setActionError("请修正标记的字段后再保存。");
      focusFirstError(nextErrors);
      return;
    }

    busyRef.current = true;
    setBusy("save");
    setActionError("");
    setActionMessage("正在保存网络设置…");
    const hadSavedConfiguration = Boolean(summary?.configured);
    let mutationCompleted = false;
    try {
      if (route === "direct") {
        if (summary?.configured && summary.protocol && summary.host && summary.port) {
          applySummary(await api.updateProxySettings({
            enabled: false,
            protocol: summary.protocol,
            host: summary.host,
            port: summary.port,
          }));
        } else {
          applySummary(await api.deleteProxySettings());
        }
      } else {
        applySummary(await api.updateProxySettings({
          enabled,
          protocol: route,
          host: host.trim(),
          port: Number(port),
          ...(username.trim() ? { username: username.trim() } : {}),
          ...(password ? { password } : {}),
          ...(clearAuthentication ? { clearAuthentication: true } : {}),
        }));
      }
      mutationCompleted = true;
      await refreshAfterMutation();
      const message = route === "direct"
        ? hadSavedConfiguration
          ? "已切换为 Direct，代理配置已保留。"
          : "Direct 直连模式已保持启用。"
        : `${route.toUpperCase()} 代理设置已保存。`;
      setActionMessage(message);
      onNotify(message);
    } catch (error) {
      const message = mutationCompleted
        ? `配置已写入，但状态刷新失败：${getErrorMessage(error)}`
        : getErrorMessage(error);
      setActionMessage("");
      setActionError(message);
      onNotify(message, "error");
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  };

  const removeConfiguration = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy("delete");
    setActionError("");
    setActionMessage("正在删除代理配置…");
    let mutationCompleted = false;
    try {
      applySummary(await api.deleteProxySettings());
      mutationCompleted = true;
      await refreshAfterMutation();
      setDeleteOpen(false);
      setActionMessage("代理配置已删除，当前使用 Direct 直连。");
      onNotify("代理配置已删除，当前使用 Direct 直连。");
    } catch (error) {
      const message = mutationCompleted
        ? `配置已删除，但状态刷新失败：${getErrorMessage(error)}`
        : getErrorMessage(error);
      setActionMessage("");
      setActionError(message);
      onNotify(message, "error");
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  };

  const closeDelete = useCallback(() => {
    if (!busyRef.current) setDeleteOpen(false);
  }, []);

  const activeRoute: ProxyRouteSelection = summary?.configured && summary.enabled && summary.protocol
    ? summary.protocol
    : "direct";
  const activeProtocolLabel = activeRoute === "direct" ? "Direct" : activeRoute === "http" ? "HTTP" : "SOCKS5";
  const activeStatusLabel = activeRoute === "direct"
    ? summary?.configured ? "直连 · 代理已停用" : "直连"
    : "代理已启用";
  const endpointChanged = Boolean(
    summary?.configured &&
    route !== "direct" &&
    (route !== summary.protocol || host.trim() !== summary.host || Number(port) !== summary.port),
  );

  return (
    <>
      <PageHeader
        title="网络代理"
        description="为授权采集、模型探测与对话请求配置统一的 HTTP 或 SOCKS5 出站代理。"
        actions={
          <button
            className="button primary"
            type="submit"
            form="proxy-settings-form"
            disabled={loading || Boolean(loadError) || busy !== null}
          >
            {busy === "save" ? <LoaderCircle className="spin" /> : <Check />}
            {busy === "save" ? "保存中" : "保存设置"}
          </button>
        }
      />

      <div className="proxy-live-status sr-only" aria-live="polite" aria-atomic="true">
        {actionError || actionMessage}
      </div>

      {loading ? (
        <div className="proxy-settings-skeleton" aria-busy="true" aria-label="正在加载代理配置">
          <div className="skeleton proxy-status-skeleton" />
          <div className="skeleton proxy-form-skeleton" />
        </div>
      ) : loadError ? (
        <section className="panel proxy-load-error" role="alert">
          <div className="error-visual"><WifiOff /></div>
          <div><h2>无法读取代理设置</h2><p>{loadError}</p></div>
          <button className="button secondary" type="button" onClick={() => void loadSettings()}><RefreshCw />重新加载</button>
        </section>
      ) : (
        <>
          <section className="proxy-status-card" aria-label="当前网络路由">
            <div className={`proxy-status-icon ${activeRoute === "direct" ? "direct" : summary?.enabled ? "enabled" : "disabled"}`}>
              {activeRoute === "direct" ? <Unplug aria-hidden="true" /> : <Network aria-hidden="true" />}
            </div>
            <div className="proxy-status-main">
              <span>当前网络路由</span>
              <strong>{activeProtocolLabel}</strong>
              <small>{activeRoute === "direct" ? "请求直接连接目标服务" : `${summary?.host ?? "尚未填写主机"}${summary?.port ? `:${summary.port}` : ""}`}</small>
            </div>
            <div className="proxy-status-meta">
              <span className={`status-badge ${activeRoute !== "direct" && summary?.enabled ? "good" : "neutral"}`}>
                {activeRoute !== "direct" && summary?.enabled ? <CheckCircle2 aria-hidden="true" /> : <CircleGauge aria-hidden="true" />}
                {activeStatusLabel}
              </span>
              <small>{summary?.updatedAt ? `更新于 ${formatDate(summary.updatedAt)}` : "尚未保存代理配置"}</small>
            </div>
          </section>

          {actionError && <div className="inline-error proxy-action-error" role="alert"><AlertTriangle />{actionError}</div>}

          <form id="proxy-settings-form" className="proxy-settings-form" onSubmit={save} aria-busy={busy === "save"}>
            <section className="panel proxy-form-panel">
              <div className="panel-heading">
                <div><h2>连接方式</h2><p>选择 Direct，或通过 HTTP / SOCKS5 转发出站请求。</p></div>
                <Settings2 aria-hidden="true" />
              </div>
              <div className="proxy-form-body">
                <fieldset className="proxy-protocol-fieldset" disabled={busy !== null}>
                  <legend>网络路由</legend>
                  <div className="proxy-protocol-options">
                    {([
                      { value: "direct" as const, label: "Direct", help: "不使用代理", icon: Unplug },
                      { value: "http" as const, label: "HTTP", help: "HTTP(S) CONNECT", icon: Globe2 },
                      { value: "socks5" as const, label: "SOCKS5", help: "TCP 代理转发", icon: Network },
                    ]).map((option) => (
                      <label className={`proxy-protocol-option ${route === option.value ? "active" : ""}`} key={option.value}>
                        <input type="radio" name="proxy-route" value={option.value} checked={route === option.value} onChange={() => selectRoute(option.value)} />
                        <option.icon aria-hidden="true" />
                        <span><strong>{option.label}</strong><small>{option.help}</small></span>
                        <Check className="protocol-check" aria-hidden="true" />
                      </label>
                    ))}
                  </div>
                  <small className="fieldset-help">Direct 会停用但保留代理配置；只有下方危险区的删除操作会永久移除连接信息。</small>
                </fieldset>

                {route === "direct" ? (
                  <div className="proxy-direct-note" role="note">
                    <Unplug aria-hidden="true" />
                    <div><strong>Direct 直连模式</strong><span>{summary?.configured ? `保存后会停用并保留 ${summary.protocol?.toUpperCase()} 代理配置，之后可随时重新启用。` : "当前没有代理配置。授权采集、模型探测与对话请求将直接连接目标服务。"}</span></div>
                  </div>
                ) : (
                  <div className="proxy-details">
                    <label className="proxy-switch">
                      <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} disabled={busy !== null} />
                      <span className="proxy-switch-track" aria-hidden="true"><span /></span>
                      <span><strong>启用代理</strong><small>关闭时保留配置，但出站请求暂时使用 Direct。</small></span>
                    </label>

                    <section className="proxy-form-section" aria-labelledby="proxy-endpoint-heading">
                      <div className="proxy-section-heading"><div><h3 id="proxy-endpoint-heading">代理端点</h3><p>只填写服务器地址，不要输入协议或路径。</p></div><ServerCog aria-hidden="true" /></div>
                      <div className="proxy-endpoint-grid">
                        <label className="field">
                          <span>主机 <b>*</b></span>
                          <input
                            ref={hostRef}
                            value={host}
                            onChange={(event) => { setHost(event.target.value); setErrors((current) => ({ ...current, host: undefined })); }}
                            onBlur={() => setErrors((current) => ({ ...current, host: hostError() || undefined }))}
                            placeholder="proxy.example.com 或 127.0.0.1"
                            autoComplete="off"
                            spellCheck={false}
                            disabled={busy !== null}
                            aria-invalid={Boolean(errors.host)}
                            aria-describedby={errors.host ? "proxy-host-error" : "proxy-host-help"}
                          />
                          {errors.host ? <small id="proxy-host-error" className="field-error" role="alert">{errors.host}</small> : <small id="proxy-host-help">支持域名、IPv4 或 IPv6，不包含 http:// 等协议前缀。</small>}
                        </label>
                        <label className="field">
                          <span>端口 <b>*</b></span>
                          <input
                            ref={portRef}
                            value={port}
                            onChange={(event) => { setPort(event.target.value.replace(/\D/g, "").slice(0, 5)); setErrors((current) => ({ ...current, port: undefined })); }}
                            onBlur={() => setErrors((current) => ({ ...current, port: portError() || undefined }))}
                            inputMode="numeric"
                            pattern="[0-9]*"
                            placeholder={PROXY_DEFAULT_PORTS[route]}
                            autoComplete="off"
                            disabled={busy !== null}
                            aria-invalid={Boolean(errors.port)}
                            aria-describedby={errors.port ? "proxy-port-error" : "proxy-port-help"}
                          />
                          {errors.port ? <small id="proxy-port-error" className="field-error" role="alert">{errors.port}</small> : <small id="proxy-port-help">有效范围 1–65535，常用端口：{PROXY_DEFAULT_PORTS[route]}。</small>}
                        </label>
                      </div>
                    </section>

                    <section className="proxy-form-section" aria-labelledby="proxy-auth-heading">
                      <div className="proxy-section-heading">
                        <div><h3 id="proxy-auth-heading">代理认证</h3><p>可选。新凭据将由本地后端加密保存且永不回显。</p></div>
                        {summary?.hasAuthentication
                          ? <span className="proxy-auth-saved"><LockKeyhole aria-hidden="true" />认证已保存</span>
                          : <LockKeyhole aria-hidden="true" />}
                      </div>
                      <div className="proxy-auth-grid">
                        <label className="field">
                          <span>用户名</span>
                          <input
                            ref={usernameRef}
                            value={username}
                            onChange={(event) => { setUsername(event.target.value); setErrors((current) => ({ ...current, authentication: undefined })); }}
                            onBlur={() => setErrors((current) => ({ ...current, authentication: authenticationError() || undefined }))}
                            placeholder={summary?.hasAuthentication ? "留空以保留已保存认证" : "可选"}
                            autoComplete="off"
                            disabled={busy !== null || clearAuthentication}
                            aria-invalid={Boolean(errors.authentication)}
                            aria-describedby="proxy-auth-help"
                          />
                        </label>
                        <label className="field">
                          <span>密码</span>
                          <input
                            type="password"
                            value={password}
                            onChange={(event) => { setPassword(event.target.value); setErrors((current) => ({ ...current, authentication: undefined })); }}
                            onBlur={() => setErrors((current) => ({ ...current, authentication: authenticationError() || undefined }))}
                            placeholder={summary?.hasAuthentication ? "留空以保留已保存认证" : "可选"}
                            autoComplete="new-password"
                            spellCheck={false}
                            disabled={busy !== null || clearAuthentication}
                            aria-invalid={Boolean(errors.authentication)}
                            aria-describedby="proxy-auth-help"
                          />
                        </label>
                      </div>
                      <small id="proxy-auth-help" className={errors.authentication ? "field-error proxy-auth-help" : "proxy-auth-help"} role={errors.authentication ? "alert" : undefined}>
                        {errors.authentication || (summary?.hasAuthentication
                          ? endpointChanged
                            ? "代理端点已更改，旧认证不会沿用；如新端点需要认证，请重新填写。"
                            : "用户名和密码留空会保留已有认证；界面不会读取或显示已保存内容。"
                          : "若需要认证，请同时填写用户名和密码。")}
                      </small>
                      {summary?.hasAuthentication && (
                        <label className="proxy-clear-auth">
                          <input
                            type="checkbox"
                            checked={clearAuthentication}
                            onChange={(event) => {
                              setClearAuthentication(event.target.checked);
                              if (event.target.checked) { setUsername(""); setPassword(""); }
                              setErrors((current) => ({ ...current, authentication: undefined }));
                            }}
                            disabled={busy !== null}
                          />
                          <span><strong>清除已保存的代理认证</strong><small>保存设置时仅移除用户名与密码，不删除代理端点。</small></span>
                        </label>
                      )}
                    </section>
                  </div>
                )}
              </div>
            </section>
          </form>

          <section className="proxy-danger-zone" aria-labelledby="proxy-danger-heading">
            <div><h2 id="proxy-danger-heading">删除代理配置</h2><p>永久删除代理主机、端口和加密认证，随后恢复 Direct 直连。</p></div>
            <button className="button secondary proxy-delete-button" type="button" onClick={() => setDeleteOpen(true)} disabled={!summary?.configured || busy !== null}><Trash2 />删除配置</button>
          </section>
        </>
      )}

      {deleteOpen && summary?.configured && (
        <ConfirmProxyDeleteModal
          busy={busy === "delete"}
          onClose={closeDelete}
          onConfirm={() => void removeConfiguration()}
        />
      )}
    </>
  );
}

function ConfirmProxyDeleteModal({ busy, onClose, onConfirm }: { busy: boolean; onClose: () => void; onConfirm: () => void }) {
  return (
    <Modal
      title="删除代理配置"
      description="代理端点和认证信息将从本地存储中永久移除。"
      onClose={onClose}
      footer={
        <>
          <button className="button secondary" type="button" onClick={onClose} disabled={busy}>取消</button>
          <button className="button danger" type="button" onClick={onConfirm} disabled={busy}>
            {busy ? <LoaderCircle className="spin" /> : <Trash2 />}
            {busy ? "删除中" : "确认删除"}
          </button>
        </>
      }
    >
      <div className="delete-summary">
        <div className="danger-symbol"><Trash2 /></div>
        <div><p>确定删除当前代理配置吗？</p><span>删除后所有出站请求将切换为 Direct</span></div>
      </div>
    </Modal>
  );
}

function Modal({ title, description, onClose, children, footer, size = "default" }: { title: string; description?: string; onClose: () => void; children: ReactNode; footer: ReactNode; size?: "default" | "wide" }) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = `modal-title-${title.replace(/\s/g, "-")}`;
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const container = ref.current;
    container?.querySelector<HTMLElement>("input, textarea, select, button")?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
      if (event.key !== "Tab" || !container) return;
      const focusable = [...container.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [href]')];
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", onKeyDown);
    document.body.classList.add("no-scroll");
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.body.classList.remove("no-scroll");
      previous?.focus();
    };
  }, [onClose]);
  return (
    <div className="modal-layer">
      <button className="modal-scrim" type="button" onClick={onClose} aria-label="关闭对话框" />
      <div className={`modal ${size === "wide" ? "wide" : ""}`} ref={ref} role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="modal-header"><div><h2 id={titleId}>{title}</h2>{description && <p>{description}</p>}</div><button className="icon-button" type="button" onClick={onClose} aria-label="关闭"><X /></button></div>
        <div className="modal-body">{children}</div>
        <div className="modal-footer">{footer}</div>
      </div>
    </div>
  );
}

function AddSourceModal({ busy, onClose, onSubmit }: { busy: boolean; onClose: () => void; onSubmit: (input: { name: string; url: string; authorizationNote?: string }) => Promise<void> }) {
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [note, setNote] = useState("");
  const [urlError, setUrlError] = useState("");
  const [noteError, setNoteError] = useState("");
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    try {
      const parsed = new URL(url);
      if (!['https:', 'http:'].includes(parsed.protocol)) throw new Error("unsupported protocol");
    } catch { setUrlError("请输入完整的 HTTPS 地址。"); return; }
    if (note.trim() && note.trim().length < 12) {
      setNoteError("授权说明至少需要 12 个字符，或留空后再提交。");
      return;
    }
    setUrlError("");
    setNoteError("");
    try { await onSubmit({ name: name.trim(), url: url.trim(), authorizationNote: note.trim() || undefined }); } catch { /* toast handles request errors */ }
  };
  return (
    <form onSubmit={submit}>
      <Modal title="添加授权来源" description="配置一个可公开访问的定向采集页面。" onClose={onClose} footer={<><button className="button secondary" type="button" onClick={onClose}>取消</button><button className="button primary" type="submit" disabled={busy || !name.trim() || !url.trim()}>{busy ? <LoaderCircle className="spin" /> : <Plus />}添加来源</button></>}>
        <div className="form-stack">
          <label className="field"><span>来源名称 <b>*</b></span><input value={name} onChange={(event) => setName(event.target.value)} placeholder="例如：社区公益 API 分享帖" autoComplete="off" /><small>使用便于识别的名称，不必包含完整网址。</small></label>
          <label className="field"><span>页面地址 <b>*</b></span><input type="url" value={url} onChange={(event) => { setUrl(event.target.value); setUrlError(""); }} placeholder="https://forum.example.com/topic/123" autoComplete="url" aria-invalid={Boolean(urlError)} aria-describedby={urlError ? "source-url-error" : "source-url-help"} />{urlError ? <small id="source-url-error" className="field-error" role="alert">{urlError}</small> : <small id="source-url-help">默认仅允许公开 HTTPS 页面，HTTP 需要后端显式启用。</small>}</label>
          <label className="field"><span>授权说明</span><textarea value={note} onChange={(event) => { setNote(event.target.value); setNoteError(""); }} placeholder="记录公开分享或允许测试的依据，便于后续审计。" rows={3} aria-invalid={Boolean(noteError)} aria-describedby={noteError ? "source-note-error" : "source-note-help"} />{noteError ? <small id="source-note-error" className="field-error" role="alert">{noteError}</small> : <small id="source-note-help">可选。填写时至少 12 个字符，建议写明公开分享范围。</small>}</label>
          <div className="form-notice"><ShieldCheck /><span>KeyScope 不会登录网站、绕过访问控制或主动扩大采集范围。</span></div>
        </div>
      </Modal>
    </form>
  );
}

function ImportModal({ busy, onClose, onSubmit }: { busy: boolean; onClose: () => void; onSubmit: (entries: CredentialImportEntry[]) => Promise<void> }) {
  const [mode, setMode] = useState<"manual" | "batch">("manual");
  const [baseUrl, setBaseUrl] = useState(DEFAULT_BASE_URL);
  const [key, setKey] = useState("");
  const [batch, setBatch] = useState("");
  const [authorized, setAuthorized] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [error, setError] = useState("");

  const parseBatch = (): CredentialImportEntry[] => batch.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line, index) => {
    const comma = line.indexOf(",");
    if (comma < 0) throw new Error(`第 ${index + 1} 行格式错误，请使用 Base URL,API key。`);
    return { baseUrl: line.slice(0, comma).trim().replace(/\/$/, ""), key: line.slice(comma + 1).trim() };
  });
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!authorized) { setError("请先确认你有权测试这些凭据。"); return; }
    try {
      const entries = mode === "manual" ? [{ baseUrl: baseUrl.trim().replace(/\/$/, ""), key: key.trim() }] : parseBatch();
      if (!entries.length || entries.some((item) => !item.baseUrl || !item.key)) throw new Error("Base URL 和 API key 均不能为空。");
      entries.forEach((item, index) => {
        try {
          new URL(item.baseUrl);
        } catch {
          throw new Error(mode === "batch" ? `第 ${index + 1} 行的 Base URL 无效。` : "Base URL 无效，请检查后重试。");
        }
      });
      setError("");
      await onSubmit(entries);
    } catch (submitError) {
      setError(getErrorMessage(submitError));
    }
  };

  return (
    <form onSubmit={submit}>
      <Modal size="wide" title="导入 OpenAI 格式凭据" description="导入后只在界面显示掩码与指纹。" onClose={onClose} footer={<><button className="button secondary" type="button" onClick={onClose}>取消</button><button className="button primary" type="submit" disabled={busy || !authorized}>{busy ? <LoaderCircle className="spin" /> : <Upload />}确认导入</button></>}>
        <div className="segmented" role="tablist" aria-label="导入方式"><button type="button" role="tab" aria-selected={mode === "manual"} className={mode === "manual" ? "active" : ""} onClick={() => { setMode("manual"); setError(""); }}>单个导入</button><button type="button" role="tab" aria-selected={mode === "batch"} className={mode === "batch" ? "active" : ""} onClick={() => { setMode("batch"); setError(""); }}>批量导入</button></div>
        {mode === "manual" ? (
          <div className="form-stack" role="tabpanel">
            <label className="field"><span>Base URL <b>*</b></span><input type="url" value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} autoComplete="url" /><small>包含版本路径，例如 https://api.example.com/v1</small></label>
            <label className="field"><span>API key <b>*</b></span><div className="secret-field"><input type={showKey ? "text" : "password"} value={key} onChange={(event) => setKey(event.target.value)} placeholder="sk-..." autoComplete="off" spellCheck={false} /><button type="button" onClick={() => setShowKey((value) => !value)} aria-label={showKey ? "隐藏 API key" : "显示 API key"}>{showKey ? <EyeOff /> : <Eye />}</button></div><small>凭据将直接交给本地后端处理。</small></label>
          </div>
        ) : (
          <div className="form-stack" role="tabpanel">
            <label className="field"><span>批量列表 <b>*</b></span><textarea className="mono-input" value={batch} onChange={(event) => setBatch(event.target.value)} placeholder={"https://api.example.com/v1,sk-example-1\nhttps://gateway.example.org/v1,sk-example-2"} rows={7} spellCheck={false} /><small>每行一条，格式为 Base URL,API key。空行会自动忽略。</small></label>
          </div>
        )}
        <label className="authorization-check"><input type="checkbox" checked={authorized} onChange={(event) => setAuthorized(event.target.checked)} /><span><Check aria-hidden="true" /></span><div><strong>我确认有权测试并处理这些凭据</strong><small>凭据来自本人、明确授权的公开分享，或其他允许测试的合法来源。</small></div></label>
        {error && <div className="inline-error" role="alert"><AlertTriangle />{error}</div>}
      </Modal>
    </form>
  );
}

function ConfirmDeleteModal({ credential, busy, onClose, onConfirm }: { credential: CredentialRecord; busy: boolean; onClose: () => void; onConfirm: () => void }) {
  return (
    <Modal title="删除凭据" description="此操作会从本地凭据池永久移除记录。" onClose={onClose} footer={<><button className="button secondary" type="button" onClick={onClose}>取消</button><button className="button danger" type="button" onClick={onConfirm} disabled={busy}>{busy ? <LoaderCircle className="spin" /> : <Trash2 />}确认删除</button></>}>
      <div className="delete-summary"><div className="danger-symbol"><Trash2 /></div><div><p>确定删除凭据 <code>{credential.masked}</code> 吗？</p><span>{shortUrl(credential.baseUrl)} · FP {credential.fingerprint}</span></div></div>
    </Modal>
  );
}

function EmptyState({ icon: Icon, title, description, action, compact = false }: { icon: LucideIcon; title: string; description: string; action?: ReactNode; compact?: boolean }) {
  return <div className={`empty-state ${compact ? "compact" : ""}`}><div className="empty-icon"><Icon /></div><h2>{title}</h2><p>{description}</p>{action && <div>{action}</div>}</div>;
}

function ErrorState({ message, onRetry }: { message: string; onRetry: () => void }) {
  return <div className="error-state"><div className="error-visual"><WifiOff /></div><h1>本地服务暂不可用</h1><p>{message}</p><button className="button primary" type="button" onClick={onRetry}><RefreshCw />重新连接</button></div>;
}

function DashboardSkeleton() {
  return <div className="skeleton-page" aria-label="正在加载" aria-busy="true"><div className="skeleton header-line" /><div className="skeleton sub-line" /><div className="skeleton-metrics">{Array.from({ length: 6 }, (_, index) => <div className="skeleton metric-box" key={index} />)}</div><div className="skeleton-grid"><div className="skeleton panel-box" /><div className="skeleton panel-box" /><div className="skeleton panel-box wide" /></div><span className="sr-only">正在加载控制台数据</span></div>;
}

function ToastItem({ toast, onClose }: { toast: Toast; onClose: () => void }) {
  const Icon = toast.tone === "success" ? CheckCircle2 : toast.tone === "error" ? AlertTriangle : Activity;
  return <div className={`toast ${toast.tone}`}><Icon /><span>{toast.message}</span><button type="button" onClick={onClose} aria-label="关闭通知"><X /></button></div>;
}
