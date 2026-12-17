"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Loader2 } from "lucide-react";
import type { SetupLibraryType, SetupOverview, SetupSource, SetupTask } from "@openstrm/shared";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SwitchRow } from "@/components/switch-row";
import { api, type DriveKind } from "@/lib/api";
import { apiErrorMessage } from "@/lib/axios";
import { accountLabel } from "@/lib/drive";
import { exampleFor, guessLibraryType, LIBRARY_TYPE_LABEL, presetDirs, sortDirs, suggestedPrefix } from "@/lib/setup";
import { Choice, Note, Problem, Say, Segments, TextButton, Working } from "./bits";

type Account = SetupOverview["accounts"][number];

/** 片库目录：勾目录、说清 Emby 怎么拿到片子，然后同步。不等它跑完就能去下一站 */
export function LibraryPanel({ overview, onChanged }: { overview: SetupOverview; onChanged: (o: SetupOverview) => void }) {
  const { accounts, tasks } = overview;
  const [name, setName] = useState(() => (accounts.find((a) => !tasks.some((t) => t.account === a.name)) ?? accounts[0])?.name ?? "");
  const [adding, setAdding] = useState(tasks.length === 0);
  const account = accounts.find((a) => a.name === name);

  return (
    <>
      {tasks.length > 0 && <TaskList tasks={tasks} showAccount={accounts.length > 1} onChanged={onChanged} />}
      {!adding ? (
        <TextButton className="text-sm" onClick={() => setAdding(true)}>
          再加几个目录
        </TextButton>
      ) : (
        <>
          {accounts.length > 1 && (
            <Segments name="library-account" label="哪个账号" value={name} options={accounts.map((a) => ({ value: a.name, label: accountLabel(a.name, a.accountType) }))} onChange={setName} />
          )}
          {account && (
            <PickDirs
              key={name}
              account={account}
              tasks={tasks.filter((t) => t.account === name)}
              playerPort={overview.playerPort}
              onSynced={(o) => {
                setAdding(false);
                onChanged(o);
              }}
            />
          )}
        </>
      )}
    </>
  );
}

const num = (n: number): string => n.toLocaleString("zh-CN");

function progressOf(t: SetupTask): string {
  switch (t.state) {
    case "running":
      return t.message || (t.total > 0 ? `正在同步 ${num(t.done)} / ${num(t.total)}` : "正在读网盘目录");
    case "queued":
      return "排队中，等前一个跑完";
    case "ok":
      return `${num(t.done)} 个文件`;
    case "idle":
      return t.message || "已经是最新的";
    case "never":
      return "还没同步过";
    case "failed":
      return t.message || "没同步成";
  }
}

/** 已经建好的目录各自跑到哪了；没成的在这里再来一次 */
function TaskList({ tasks, showAccount, onChanged }: { tasks: SetupTask[]; showAccount: boolean; onChanged: (o: SetupOverview) => void }) {
  const [problem, setProblem] = useState("");
  const sync = async (id: string) => {
    setProblem("");
    try {
      onChanged(await api.setup.sync([id]));
    } catch (err) {
      setProblem(apiErrorMessage(err, "没能开始同步"));
    }
  };
  return (
    <>
      <ul className="divide-y rounded-lg border">
        {tasks.map((t) => (
          <li key={t.id} className="flex flex-wrap items-baseline gap-x-4 gap-y-1 px-3.5 py-2.5 text-sm">
            <span className="font-medium [overflow-wrap:anywhere]">{showAccount ? `${t.account} · ${t.originPath}` : t.originPath}</span>
            <span className={t.state === "failed" ? "min-w-0 text-destructive [overflow-wrap:anywhere]" : "text-muted-foreground tabular-nums"}>{progressOf(t)}</span>
            {(t.state === "failed" || t.state === "never") && (
              <TextButton className="ml-auto" onClick={() => void sync(t.id)}>
                {t.state === "failed" ? "再试一次" : "现在同步"}
              </TextButton>
            )}
          </li>
        ))}
      </ul>
      {problem && <Problem>{problem}</Problem>}
    </>
  );
}

/** 115 以外的没有「播放器直接取」可选，只问 Emby 从哪里读 */
const MOUNT_QUESTION: Record<Exclude<DriveKind, "115">, { title: string; note: string }> = {
  quark: { title: "夸克网盘挂载在 Emby 的哪里？", note: "只有 115 能让播放器直接取。夸克要先用 rclone、CloudDrive2 或者 OpenList 挂载给 Emby，播放的流量经过这台机器。" },
  openlist: { title: "Emby 从哪里读 OpenList 里的片子？", note: "先填上了 OpenList 自己的下载地址，这样不用挂载。已经挂载给 Emby 的，改成挂载目录。" },
  cd2: { title: "CloudDrive2 挂载在 Emby 的哪里？", note: "填 CloudDrive2 的挂载点，后面接的是它里面的路径，比如 /115/电影。" },
};

function PickDirs({ account, tasks, playerPort, onSynced }: { account: Account; tasks: SetupTask[]; playerPort: number; onSynced: (o: SetupOverview) => void }) {
  const is115 = account.accountType === "115";
  const before = tasks[0];
  const [picked, setPicked] = useState<Map<string, SetupLibraryType>>(new Map());
  // 再加目录时沿用上一次的办法：同一个网盘多半挂在同一个地方
  const [mode, setMode] = useState<SetupSource["mode"]>(is115 && (!before || before.strmPrefix === `/115/${account.name}`) ? "direct" : "path");
  const [prefix, setPrefix] = useState(before && before.strmPrefix !== `/115/${account.name}` ? before.strmPrefix : suggestedPrefix(account.accountType, account.url));
  const [redirect, setRedirect] = useState(before ? before.enable302 : true);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");

  const sync = async () => {
    setBusy(true);
    setProblem("");
    try {
      onSynced(
        await api.setup.library({
          account: account.name,
          dirs: [...picked].map(([path, libraryType]) => ({ path, libraryType })),
          source: mode === "direct" ? { mode } : { mode, prefix: prefix.trim(), enable302: is115 && redirect },
        }),
      );
    } catch (err) {
      setProblem(apiErrorMessage(err, "没能开始同步"));
      setBusy(false);
    }
  };

  const first = [...picked][0];
  const example = first ? exampleFor(account.name, first[0], first[1]) : null;
  return (
    <div className="space-y-6">
      <div className="space-y-3">
        <Say title="哪些目录里放着片子？">
          <Note>第一次先勾一两个，能播了再加也不迟。</Note>
        </Say>
        <DirTree account={account.name} locked={tasks.map((t) => t.originPath.split("/").filter((s) => s.trim()).join("/"))} picked={picked} onChange={setPicked} preset={tasks.length === 0} />
      </div>

      <div className="space-y-3">
        {account.accountType === "115" ? (
          <fieldset className="space-y-3">
            <legend className="mb-3 text-base font-medium">播放时片子从哪里来？</legend>
            <Choice name="source" checked={mode === "direct"} onSelect={() => setMode("direct")} title="播放器直接从 115 取">
              不用挂载网盘，流量也不经过这台机器。播放器要连 OpenStrm 的 {playerPort} 端口，放的是原片，不能转码。
            </Choice>
            <Choice name="source" checked={mode === "path"} onSelect={() => setMode("path")} title="我已经把网盘挂载给 Emby 了">
              用 rclone、CloudDrive2 或者 OpenList 挂好的选这个。Emby 自己读得到文件，能显示编码和音轨，续播也更准。
            </Choice>
          </fieldset>
        ) : (
          <Say title={MOUNT_QUESTION[account.accountType].title}>
            <Note>{MOUNT_QUESTION[account.accountType].note}</Note>
          </Say>
        )}
        {mode === "path" && (
          <div className="space-y-3">
            <div className="space-y-2">
              <Label htmlFor="mount-prefix">{account.accountType === "openlist" ? "OpenList 的下载地址，或者挂载目录" : "网盘在 Emby 里是哪个目录"}</Label>
              <Input id="mount-prefix" value={prefix} onChange={(e) => setPrefix(e.target.value)} placeholder={is115 ? "/mnt/115" : "/mnt/cloud"} spellCheck={false} className="font-mono" />
              <Note>
                {/^https?:/i.test(prefix.trim())
                  ? "Emby 要能访问到这个地址，OpenList 里对应的存储要关掉签名。"
                  : "照 Emby 容器里看到的写，和宿主机上的常常不一样。说不准就先空着，连上 Emby 以后帮你找。"}
              </Note>
            </div>
            {is115 && (
              <SwitchRow
                label="播放时还是走 115 直链（302）"
                description={redirect ? "挂载只拿来读片子的信息。播放不经过这台机器，不能转码。" : "播放走挂载，流量经过这台机器。可以转码，播放器直接连 Emby 也行。"}
                checked={redirect}
                onCheckedChange={setRedirect}
              />
            )}
          </div>
        )}
      </div>

      {example && (
        <div className="space-y-2 text-sm text-muted-foreground">
          <p>每部片在本地生成一个同名的小文件给 Emby 读，网盘上的不动。</p>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 [&_dd]:font-mono [&_dd]:text-[13px] [&_dd]:break-all [&_dd]:text-foreground">
            <dt>网盘上</dt>
            <dd>{example.remote}</dd>
            <dt>本地</dt>
            <dd>{example.local}</dd>
            {mode === "path" && prefix.trim() && (
              <>
                <dt>里面写着</dt>
                <dd>{`${prefix.trim().replace(/\/+$/, "")}/${example.remote}`}</dd>
              </>
            )}
          </dl>
        </div>
      )}

      {problem && <Problem>{problem}</Problem>}
      <Button onClick={() => void sync()} disabled={picked.size === 0 || busy}>
        {busy && <Loader2 className="animate-spin" />}
        {picked.size === 0 ? "先勾一个目录" : `同步这 ${picked.size} 个目录`}
      </Button>
    </div>
  );
}

type Branch = { dirs: string[] } | { problem: string } | "loading";

/** 网盘目录：先列根目录，像放片子的提前勾上；要更里面的点箭头展开。locked 是已经在同步的 */
function DirTree({ account, locked, picked, onChange, preset }: { account: string; locked: string[]; picked: Map<string, SetupLibraryType>; onChange: (v: Map<string, SetupLibraryType>) => void; preset: boolean }) {
  const [branches, setBranches] = useState<Record<string, Branch>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const taken = useMemo(() => new Set(locked), [locked]);

  const load = useCallback(
    async (path: string): Promise<string[]> => {
      setBranches((b) => ({ ...b, [path]: "loading" }));
      try {
        const dirs = sortDirs((await api.directory.remote(account, path)).map((d) => d.name));
        setBranches((b) => ({ ...b, [path]: { dirs } }));
        return dirs;
      } catch (err) {
        setBranches((b) => ({ ...b, [path]: { problem: apiErrorMessage(err, "读不到网盘目录") } }));
        return [];
      }
    },
    [account],
  );

  useEffect(() => {
    let alive = true;
    void load("").then((dirs) => {
      if (alive && preset) onChange(presetDirs(dirs));
    });
    return () => {
      alive = false;
    };
    // 只在打开这个账号时来一遍，onChange 每次渲染都是新的
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load]);

  const toggle = (path: string, on: boolean) => {
    const next = new Map(picked);
    if (on) {
      // 勾了上级就包含下面的：下面单独勾过的去掉，不然同一部片会有两份
      for (const p of next.keys()) if (p.startsWith(`${path}/`)) next.delete(p);
      next.set(path, guessLibraryType(path.split("/").pop()!) ?? guessLibraryType(path) ?? "mixed");
    } else next.delete(path);
    onChange(next);
  };

  const expand = (path: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (!next.delete(path)) next.add(path);
      return next;
    });
    if (branches[path] === undefined) void load(path);
  };

  const rows = (path: string, depth: number): React.ReactNode => {
    const branch = branches[path];
    if (branch === undefined || branch === "loading") return <li className="px-3.5 py-3">{<Working>正在读网盘目录…</Working>}</li>;
    if ("problem" in branch) {
      return (
        <li className="space-y-2 px-3.5 py-3">
          <Problem>{branch.problem}</Problem>
          <TextButton className="text-sm" onClick={() => void load(path)}>
            再读一次
          </TextButton>
        </li>
      );
    }
    if (branch.dirs.length === 0) {
      return (
        <li className="px-3.5 py-3">
          <Note>
            {path ? "里面没有文件夹了。" : "网盘里还没有文件夹。先建一个，把片子放进去，再"}
            {!path && <TextButton onClick={() => void load("")}>重新读一次</TextButton>}
          </Note>
        </li>
      );
    }
    return branch.dirs.map((name) => {
      const full = path ? `${path}/${name}` : name;
      const covered = [...picked.keys(), ...taken].some((p) => full.startsWith(`${p}/`));
      const done = taken.has(full);
      const type = picked.get(full);
      const open = expanded.has(full);
      const id = `dir-${full}`;
      return (
        <li key={full} className={depth > 0 ? "border-t" : "border-t first:border-t-0"}>
          <div className="flex min-h-11 items-center gap-2 pr-3" style={{ paddingLeft: `${0.875 + depth * 1.25}rem` }}>
            <Checkbox id={id} checked={done || covered || type !== undefined} disabled={done || covered} onCheckedChange={(v) => toggle(full, v === true)} />
            <label htmlFor={id} className="flex min-h-9 min-w-0 flex-1 cursor-pointer items-center text-sm [overflow-wrap:anywhere]">
              {name}
            </label>
            {done && <span className="text-sm text-muted-foreground">已经在同步</span>}
            {type !== undefined && (
              <Select value={type} onValueChange={(v) => v && onChange(new Map(picked).set(full, v as SetupLibraryType))}>
                <SelectTrigger size="sm" className="w-20" aria-label={`${name} 里是什么`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(LIBRARY_TYPE_LABEL).map(([value, label]) => (
                    <SelectItem key={value} value={value}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            <Button type="button" variant="ghost" size="icon" className="size-8" aria-expanded={open} aria-label={`${open ? "收起" : "看看"} ${name} 里面`} onClick={() => expand(full)}>
              {open ? <ChevronDown /> : <ChevronRight />}
            </Button>
          </div>
          {open && <ul>{rows(full, depth + 1)}</ul>}
        </li>
      );
    });
  };

  return <ul className="max-h-[26rem] overflow-y-auto rounded-lg border">{rows("", 0)}</ul>;
}
