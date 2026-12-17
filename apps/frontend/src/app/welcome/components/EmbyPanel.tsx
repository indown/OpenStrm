"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import type { EmbyFound, SetupEmby, SetupOverview, SetupTask } from "@openstrm/shared";
import { TreeSelectDialog } from "@/components/TreeSelectDialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SecretInput } from "@/components/ui/secret-input";
import { api } from "@/lib/api";
import { apiErrorMessage } from "@/lib/axios";
import { accountLabel } from "@/lib/drive";
import { unansweredTasks, unreadableTasks, unseenTasks, unshelvedTasks } from "@/lib/setup";
import { Check, CopyLine, Fix, Note, Problem, Say, Segments, TextButton, Watching, Working } from "./bits";

interface EmbyPanelProps {
  overview: SetupOverview;
  /** null：还没连，或者正在核对 */
  emby: SetupEmby | null;
  /** 核对的时候出的错 */
  problem: string;
  /** 体检：说法不一样，「加上这一行」换成「多半是漏了这一行」 */
  checkup: boolean;
  /** 连上了，给的是新的现状；目录和媒体库还没核对 */
  onConnected: (overview: SetupOverview) => Promise<void>;
  /** 改了任务或者建了媒体库：重新拿一遍 */
  onChanged: () => Promise<unknown>;
  /** 换挂载目录时出了错 */
  onSourceFailed: (taskIds: string[]) => Promise<void>;
  /** 用的不是 Emby，到这里为止 */
  onLeave: () => void;
}

/** Emby：先连上（地址自己找，登录一次换密钥），再核对它看得到 strm 目录、读得到挂载，最后建媒体库 */
export function EmbyPanel(props: EmbyPanelProps) {
  const { overview, emby, problem, onConnected, onLeave } = props;
  const [again, setAgain] = useState(false);
  if (!overview.emby.hasKey || again || (emby && !emby.check.key.ok && emby.check.address.ok)) {
    return (
      <Connect
        saved={overview.emby.url}
        expired={Boolean(emby && !emby.check.key.ok)}
        hostDir={overview.hostDir}
        onConnected={async (next) => {
          setAgain(false);
          await onConnected(next);
        }}
        onLeave={onLeave}
      />
    );
  }
  if (problem) {
    return (
      <>
        <Problem>{problem}</Problem>
        <Watching>过几秒会自己再试。</Watching>
      </>
    );
  }
  if (!emby) return <Working>正在核对 Emby…</Working>;
  return <Verdict {...props} emby={emby} onReconnect={() => setAgain(true)} />;
}

/** 后端只收主机名和 IPv4：IPv6 打开的就不带，照样试别的几个地址 */
const PLAIN_HOST = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i;

function Connect({ saved, expired, hostDir, onConnected, onLeave }: { saved: string; expired: boolean; hostDir: string; onConnected: (overview: SetupOverview) => Promise<void>; onLeave: () => void }) {
  /** null：正在找 */
  const [found, setFound] = useState<EmbyFound[] | null>(saved ? [] : null);
  const [url, setUrl] = useState(saved);
  const [manual, setManual] = useState(saved !== "");
  const [byKey, setByKey] = useState(false);
  const [login, setLogin] = useState({ username: "", password: "" });
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [other, setOther] = useState(false);

  const search = useCallback(async () => {
    setFound(null);
    setManual(false);
    try {
      const { hostname } = window.location;
      const list = (await api.emby.detect(PLAIN_HOST.test(hostname) ? hostname : undefined)).found;
      setFound(list);
      setUrl(list[0]?.url ?? "");
    } catch {
      setFound([]);
    }
  }, []);
  useEffect(() => {
    if (!saved) void search();
  }, [saved, search]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setProblem("");
    try {
      await onConnected(await api.setup.connectEmby(byKey ? { url: url.trim(), apiKey: apiKey.trim() } : { url: url.trim(), username: login.username.trim(), password: login.password }));
    } catch (err) {
      setProblem(apiErrorMessage(err, "没连上，再试一次"));
    } finally {
      setBusy(false);
    }
  };

  if (other) return <NotEmby hostDir={hostDir} onBack={() => setOther(false)} onLeave={onLeave} />;
  if (found === null) return <Working>在找 Emby…</Working>;

  const hit = found.find((f) => f.url === url);
  const ready = url.trim() !== "" && (byKey ? apiKey.trim() !== "" : login.username.trim() !== "");
  return (
    <>
      {hit && !manual ? (
        <div className="space-y-2.5">
          <Say title={`找到了：${hit.name || "Emby"}，版本 ${hit.version}`} />
          {found.length > 1 && <Segments name="emby-found" label="用哪个 Emby" value={url} options={found.map((f) => ({ value: f.url, label: `${f.name || "Emby"}（${f.url}）` }))} onChange={setUrl} />}
          <Note>
            <code className="font-mono">{hit.url}</code>　<TextButton onClick={() => setManual(true)}>不是这个，手动填</TextButton>
          </Note>
        </div>
      ) : (
        <Say title={expired ? "Emby 不认原来的密钥了，重新连一次" : saved ? "换一台 Emby，或者重新连一次" : found.length === 0 ? "没找到 Emby，把地址填上" : "Emby 的地址"}>
          {!saved && found.length === 0 && (
            <Note>
              在别的机器上、或者改过端口的会找不到。还没装的先装好，再<TextButton onClick={() => void search()}>找一次</TextButton>。
            </Note>
          )}
        </Say>
      )}
      <form className="space-y-4" onSubmit={(e) => void submit(e)}>
        {(manual || !hit) && (
          <div className="space-y-2">
            <Label htmlFor="emby-url">地址</Label>
            <Input id="emby-url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="http://192.168.1.10:8096" inputMode="url" spellCheck={false} className="font-mono" />
          </div>
        )}
        {byKey ? (
          <div className="space-y-2">
            <Label htmlFor="emby-key">API 密钥</Label>
            <SecretInput id="emby-key" value={apiKey} onChange={setApiKey} placeholder="在 Emby 的「API 密钥」页里新建" />
            {URL.canParse(url.trim()) && (
              <Note>
                <a href={`${url.trim().replace(/\/+$/, "")}/web/index.html#!/apikeys`} target="_blank" rel="noreferrer" className="text-brand hover:underline">
                  打开 Emby 的 API 密钥页
                </a>
              </Note>
            )}
          </div>
        ) : (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="emby-user">Emby 管理员</Label>
                <Input id="emby-user" value={login.username} onChange={(e) => setLogin({ ...login, username: e.target.value })} autoComplete="off" autoCapitalize="none" spellCheck={false} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="emby-password">密码</Label>
                <SecretInput id="emby-password" value={login.password} onChange={(password) => setLogin({ ...login, password })} />
              </div>
            </div>
            <Note>只登录这一次。OpenStrm 会在 Emby 里建一个自己的密钥，账号和密码不保存。</Note>
          </>
        )}
        {problem && <Problem>{problem}</Problem>}
        <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
          <Button disabled={!ready || busy}>
            {busy && <Loader2 className="animate-spin" />}
            连上 Emby
          </Button>
          <TextButton className="text-sm" onClick={() => setByKey((v) => !v)}>
            {byKey ? "用账号登录" : "我有 API 密钥"}
          </TextButton>
          <TextButton className="text-sm text-muted-foreground" onClick={() => setOther(true)}>
            我用的不是 Emby
          </TextButton>
        </div>
      </form>
    </>
  );
}

/** Jellyfin、Kodi 这些：strm 照样能用，只是接不上直链，这里帮到哪说到哪 */
function NotEmby({ hostDir, onBack, onLeave }: { hostDir: string; onBack: () => void; onLeave: () => void }) {
  return (
    <>
      <Say title="别的媒体服务器也能读 strm，只是没有直链">
        <Note>302 直链只认 Emby。Jellyfin、Kodi 这些要自己读得到网盘：把网盘挂载给它，再到「任务」里把每个任务的 302 关掉、前缀改成挂载目录。</Note>
      </Say>
      <div className="space-y-2">
        {hostDir ? (
          <>
            <Note>strm 在这个目录里，挂给它，媒体库指过去就行：</Note>
            <CopyLine text={hostDir} label="复制 strm 目录" />
          </>
        ) : (
          <Note>strm 在 OpenStrm 那份 compose 里挂到 /app/data 的目录，把它也挂给媒体服务器，媒体库指过去就行。</Note>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
        <Button onClick={onLeave}>知道了，进管理界面</Button>
        <TextButton className="text-sm" onClick={onBack}>
          还是接 Emby
        </TextButton>
      </div>
    </>
  );
}

/** strm 目录挂给 Emby 的那一行。宿主机上的路径看不出来的，说清左边该填什么。parts：别的都看得到、只漏了这几个任务的目录 */
function MountStrm({ hostDir, parts, checkup }: { hostDir: string; parts: SetupTask[]; checkup: boolean }) {
  const host = hostDir || "/你的路径/openstrm/data";
  const lines = parts.length > 0 ? parts.map(({ targetPath }) => `- ${host}/${targetPath}:/strm/${targetPath}`) : [`- ${host}:/strm`];
  return (
    <Fix>
      <p>
        {checkup
          ? `多半是 Emby 的 docker-compose.yml 里漏了${lines.length > 1 ? "这几行" : "这一行"}。加回去，再重启 Emby：`
          : `给 Emby 的 docker-compose.yml 的 volumes 加上${lines.length > 1 ? "这几行" : "这一行"}，再重启 Emby：`}
      </p>
      {lines.map((line) => (
        <CopyLine key={line} text={line} label="复制这一行" />
      ))}
      {!hostDir && <Note>冒号左边的 {host} 换成 OpenStrm 那份 compose 里挂到 /app/data 的目录，要写完整路径。</Note>}
      <Note>Emby 不是用 Docker 装的，要能直接打开冒号左边那个目录。</Note>
      <Watching>改好不用回来点，这里一直在看。</Watching>
    </Fix>
  );
}

function Verdict({ overview, emby, checkup, onChanged, onSourceFailed, onReconnect }: EmbyPanelProps & { emby: SetupEmby; onReconnect: () => void }) {
  /** 一个都看不到就是 strm 目录没挂；看得到一部分的，漏的是这几个 */
  const unseen = unseenTasks(overview, emby);
  const stuck = unreadableTasks(overview, emby);
  /** 说了自己去建的不再问 */
  const unshelved = unshelvedTasks(overview, emby).filter((t) => !t.ownLibrary);
  const { address } = emby.check;
  /** 开着 302、挂载目录却读不到的：照样能播，提醒一声 */
  const noted = overview.tasks.filter((t) => t.enable302 && emby.tasks.some((x) => x.id === t.id && x.mount === "missing"));
  const shelved = [...new Set(emby.tasks.map((t) => t.library).filter(Boolean))];
  const names = (tasks: SetupTask[]) => tasks.map((t) => t.originPath).join("、");
  const strmTitle = () => {
    if (!emby.dir) return checkup ? "看不到 strm 目录了，媒体库里的片会慢慢消失" : "看不到 strm 目录，建了媒体库也是空的";
    if (unseen.length > 0) return `看得到「${names(overview.tasks.filter((t) => !unseen.includes(t)))}」的 strm`;
    // 一个一个子目录挂的，没有一个总的路径可说
    if (emby.tasks.some((t) => !t.dir.startsWith(emby.dir))) return "看得到 strm 目录";
    return (
      <>
        看得到 strm 目录，在 Emby 里是 <code className="font-mono text-[13px]">{emby.dir}</code>
      </>
    );
  };

  return (
    <>
      <ul className="space-y-3.5">
        <Check tone={address.ok ? "ok" : "bad"} title={address.ok ? `连得上${emby.check.server?.name ? `「${emby.check.server.name}」` : " Emby"}，密钥有效` : `连不上 Emby：${address.message}`}>
          {address.ok ? null : (
            <Fix>
              <p>Emby 正在重启的话，等它起来就好。换了地址的，重新连一次。</p>
              <Watching>这里一直在看，通了会自己往下走。</Watching>
            </Fix>
          )}
        </Check>
        {address.ok && (
          <Check tone={emby.dir ? "ok" : "bad"} title={strmTitle()}>
            {emby.dir ? null : <MountStrm hostDir={overview.hostDir} parts={[]} checkup={checkup} />}
          </Check>
        )}
        {address.ok && emby.dir && unseen.length > 0 && (
          <Check tone="bad" title={`看不到「${names(unseen)}」的 strm，里面的片子进不了 Emby`}>
            <MountStrm hostDir={overview.hostDir} parts={unseen} checkup={checkup} />
          </Check>
        )}
        {address.ok && emby.dir && groupBySource(stuck).map((g) => (
          <Check key={g[0]!.id} tone="bad" title={mountTitle(g, overview)}>
            <MountDrive tasks={g} mountPoints={emby.mountPoints} onChanged={onChanged} onFailed={onSourceFailed} />
          </Check>
        ))}
        {address.ok && emby.dir && groupBySource(unansweredTasks(overview, emby)).map((g) => (
          <Check
            key={g[0]!.id}
            tone="warn"
            title={
              <>
                还不知道 Emby 读不读得到 <MountPath task={g[0]!} />，它没答上来，多半是网盘那边回得慢。这里会接着问。
              </>
            }
          />
        ))}
        {address.ok && emby.dir && groupBySource(noted).map((g) => <NotedMount key={g[0]!.id} tasks={g} mountPoints={emby.mountPoints} onChanged={onChanged} onFailed={onSourceFailed} />)}
        {address.ok && emby.dir && stuck.length === 0 && shelved.length > 0 && <Check tone="ok" title={`媒体库：${shelved.join("、")}`} />}
      </ul>
      {address.ok && emby.dir && stuck.length === 0 && unshelved.length > 0 && <Shelve key={unshelved.map((t) => t.id).join()} tasks={unshelved} emby={emby} onChanged={onChanged} />}
      <TextButton className="text-sm text-muted-foreground" onClick={onReconnect}>
        换一台 Emby
      </TextButton>
    </>
  );
}

/** 同一个账号写着同一个前缀的一起处理 */
function groupBySource(tasks: SetupTask[]): SetupTask[][] {
  const groups = new Map<string, SetupTask[]>();
  for (const t of tasks) {
    const key = JSON.stringify([t.account, t.strmPrefix]);
    groups.set(key, [...(groups.get(key) ?? []), t]);
  }
  return [...groups.values()];
}

/** strm 里写着的网盘目录 */
const MountPath = ({ task }: { task: SetupTask }) => <code className="font-mono text-[13px]">{`${task.strmPrefix}/${task.originPath.replace(/^\/+/, "")}`}</code>;

function mountTitle(tasks: SetupTask[], overview: SetupOverview): React.ReactNode {
  const { account, accountType, strmPrefix } = tasks[0]!;
  const which = overview.accounts.length > 1 ? `「${accountLabel(account, accountType)}」` : "网盘";
  if (!strmPrefix) return `还不知道${which}挂载在 Emby 的哪个目录，先告诉它才能播`;
  return (
    <>
      Emby 读不到 <MountPath task={tasks[0]!} />
    </>
  );
}

interface MountProps {
  tasks: SetupTask[];
  /** Emby 现在的挂载点：变了就再去找一遍 */
  mountPoints: string[];
  onChanged: () => Promise<unknown>;
  onFailed: (taskIds: string[]) => Promise<void>;
}

function NotedMount(props: MountProps) {
  const [fixing, setFixing] = useState(false);
  return (
    <Check
      tone="warn"
      title={
        <>
          挂载目录 <code className="font-mono text-[13px]">{props.tasks[0]!.strmPrefix}</code> 里没找到片子。播放走直链，不受影响，只是 Emby 看不到编码和音轨。
          {!fixing && <TextButton onClick={() => setFixing(true)}>改一下</TextButton>}
        </>
      }
    >
      {fixing ? <MountDrive {...props} /> : null}
    </Check>
  );
}

/** 网盘挂载在 Emby 的哪里：先去 Emby 那边找，找到了点一下就改好；找不到的自己填，或者从它的目录里选 */
function MountDrive({ tasks, mountPoints, onChanged, onFailed }: MountProps) {
  const { accountType, strmPrefix, enable302 } = tasks[0]!;
  /** null：正在找 */
  const [found, setFound] = useState<string[] | null>(null);
  const [prefix, setPrefix] = useState(strmPrefix);
  const [browsing, setBrowsing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const ids = tasks.map((t) => t.id);
  const key = ids.join();

  /** 点了几次「现在就找」 */
  const [asked, setAsked] = useState(0);
  const points = mountPoints.join("\n");
  // Emby 多挂了东西就自己再找一遍。这时不收掉下面的输入框：人可能正在填
  useEffect(() => {
    let alive = true;
    void api.setup
      .findMounts(key.split(","))
      .then((r) => r.found, () => [])
      .then((list) => alive && setFound(list));
    return () => {
      alive = false;
    };
  }, [key, points, asked]);

  const use = async (source: Parameters<typeof api.setup.source>[1]) => {
    setBusy(true);
    setProblem("");
    try {
      await api.setup.source(ids, source);
      await onChanged();
    } catch (err) {
      setProblem(apiErrorMessage(err, "没改成"));
      await onFailed(ids).catch(() => {});
    } finally {
      setBusy(false);
    }
  };
  // 还没填过的 115：挂载好了播放仍走直链，和建任务时的默认一样
  const redirect = accountType === "115" && (enable302 || !strmPrefix);
  /** 已经填过目录的，挂到那里就行，不用再改一次任务 */
  const target = /^\/[^\s:]+$/.test(strmPrefix) ? strmPrefix : "/mnt/cloud";

  return (
    <Fix>
      {found === null ? (
        <Working>正在 Emby 那边找这个网盘…</Working>
      ) : found.length > 0 ? (
        <div className="space-y-2">
          <p>在 Emby 里找到了，内容和网盘对得上：</p>
          <div className="flex flex-wrap gap-2">
            {found.map((p) => (
              <Button key={p} type="button" size="sm" disabled={busy} onClick={() => void use({ mode: "path", prefix: p, enable302: redirect })}>
                用 <code className="font-mono">{p}</code>
              </Button>
            ))}
          </div>
        </div>
      ) : (
        <div className="space-y-2">
          <p>Emby 里没看到这个网盘。已经挂载在宿主机上的，给 Emby 的 docker-compose.yml 也加上，再重启 Emby：</p>
          <CopyLine text={`- /宿主机上的挂载目录:${target}:rslave`} label="复制这一行" />
          <Note>末尾的 rslave 别漏：网盘重新挂载以后，Emby 那边才跟得上。</Note>
          <Watching>
            加好重启以后，这里会自己再找一遍。没动静的，
            <TextButton
              onClick={() => {
                setFound(null);
                setAsked((n) => n + 1);
              }}
            >
              现在就找
            </TextButton>
            。
          </Watching>
        </div>
      )}
      {found !== null && (
        <form
          className="space-y-2"
          onSubmit={(e) => {
            e.preventDefault();
            void use({ mode: "path", prefix: prefix.trim(), enable302: redirect });
          }}
        >
          <Label htmlFor={`mount-${key}`}>{found.length > 0 ? "或者自己填" : "挂好以后填在这里"}</Label>
          <div className="flex flex-wrap gap-2">
            <Input id={`mount-${key}`} value={prefix} onChange={(e) => setPrefix(e.target.value)} placeholder="/mnt/cloud" spellCheck={false} className="min-w-48 flex-1 bg-card font-mono" />
            <Button type="button" variant="outline" onClick={() => setBrowsing(true)}>
              从 Emby 里选
            </Button>
            <Button variant={found.length > 0 ? "outline" : "default"} disabled={busy || !prefix.trim()}>
              {busy && <Loader2 className="animate-spin" />}
              就用它
            </Button>
          </div>
        </form>
      )}
      {problem && <Problem>{problem}</Problem>}
      {accountType === "115" && (
        <TextButton disabled={busy} onClick={() => void use({ mode: "direct" })}>
          不挂载了，播放器直接从 115 取
        </TextButton>
      )}
      <TreeSelectDialog open={browsing} onOpenChange={setBrowsing} title="网盘在 Emby 的哪个目录" description="列的是 Emby 那台机器上看到的目录" load={api.setup.embyDirs} onConfirm={setPrefix} />
    </Fix>
  );
}

function Shelve({ tasks, emby, onChanged }: { tasks: SetupTask[]; emby: SetupEmby; onChanged: () => Promise<unknown> }) {
  const [picked, setPicked] = useState(() => new Set(tasks.map((t) => t.id)));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const dirOf = (id: string): string => emby.tasks.find((x) => x.id === id)?.dir ?? "";
  /** 先同步了里面的一层、已经有自己的媒体库，现在又要给上级建一个的 */
  const doubled = emby.tasks.filter((x) => x.library && [...picked].some((id) => x.dir.startsWith(dirOf(id)) && /^[\\/]/.test(x.dir.slice(dirOf(id).length))));
  const run = async (job: () => Promise<unknown>) => {
    setBusy(true);
    setProblem("");
    try {
      await job();
      await onChanged();
    } catch (err) {
      setProblem(apiErrorMessage(err, "没建成，再试一次"));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-3.5">
      <Say title={tasks.length > 1 ? "要在 Emby 里建这几个媒体库吗？" : "要在 Emby 里建这个媒体库吗？"} />
      <ul className="divide-y rounded-lg border">
        {tasks.map((t) => (
          <li key={t.id} className="flex min-h-11 items-center gap-3 px-3.5 py-1.5 text-sm">
            <Checkbox
              id={`shelve-${t.id}`}
              checked={picked.has(t.id)}
              onCheckedChange={(v) =>
                setPicked((prev) => {
                  const next = new Set(prev);
                  if (v === true) next.add(t.id);
                  else next.delete(t.id);
                  return next;
                })
              }
            />
            <label htmlFor={`shelve-${t.id}`} className="min-w-0 flex-1 cursor-pointer [overflow-wrap:anywhere]">
              {t.originPath.split("/").pop()}
            </label>
            <code className="font-mono text-[13px] break-all text-muted-foreground">{dirOf(t.id)}</code>
          </li>
        ))}
      </ul>
      {doubled.length > 0 && (
        <Note>
          「{[...new Set(doubled.map((x) => x.library))].join("、")}」已经是单独的媒体库了，里面的片子会在两个库里都出现。不想重复的，建好以后到 Emby 里把它删掉。
        </Note>
      )}
      {problem && <Problem>{problem}</Problem>}
      <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
        <Button
          disabled={busy || picked.size === 0}
          onClick={() =>
            void run(async () => {
              await api.setup.createLibraries([...picked]);
              // 没勾的是用户不要的，别接着问
              const left = tasks.filter((t) => !picked.has(t.id)).map((t) => t.id);
              if (left.length > 0) await api.setup.guide({ ownLibraries: left });
            })
          }
        >
          {busy && <Loader2 className="animate-spin" />}
          建好{picked.size > 1 ? "它们" : "它"}
        </Button>
        <TextButton className="text-sm text-muted-foreground" disabled={busy} onClick={() => void run(() => api.setup.guide({ ownLibraries: tasks.map((t) => t.id) }))}>
          我自己去 Emby 里建
        </TextButton>
      </div>
    </div>
  );
}
