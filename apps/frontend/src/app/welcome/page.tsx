"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Image from "next/image";
import { useRouter } from "next/navigation";
import type { SetupEmby, SetupOverview, SetupPlayState } from "@openstrm/shared";
import { ThemeToggle } from "@/components/theme-toggle";
import { Button } from "@/components/ui/button";
import { usePolling } from "@/hooks/use-polling";
import { api } from "@/lib/api";
import { apiErrorMessage, getToken } from "@/lib/axios";
import { latest } from "@/lib/latest";
import { checkupFocus, embyUnsettled, nextStation, STATION_NAME, stationsOf, usedAccounts, type StationKey, type Stations } from "@/lib/setup";
import { loginUrl, sitePath } from "@/lib/site-path";
import { Problem, TextButton, Working } from "./components/bits";
import { DrivePanel } from "./components/DrivePanel";
import { EmbyPanel } from "./components/EmbyPanel";
import { Finished } from "./components/Finished";
import { Gate } from "./components/Gate";
import { LibraryPanel } from "./components/LibraryPanel";
import { PlayPanel } from "./components/PlayPanel";
import { Wire } from "./components/Wire";

const GUIDE_ACTIONS: Record<StationKey, string> = { drive: "换账号", library: "看进度", emby: "再看一下", play: "看地址" };
const CHECKUP_ACTIONS: Record<StationKey, string> = { drive: "看账号", library: "看任务", emby: "看详情", play: "看地址" };
/** 体检时还没接的 */
const MISSING_ACTIONS: Record<StationKey, string> = { drive: "去添加", library: "去勾目录", emby: "去连上", play: "看地址" };
/** 体检时往回看多久：这段时间里放出来过的才算通，连着 Emby、却没走播放代理的设备要点名 */
const CHECKUP_WINDOW_MS = 10 * 60_000;

/**
 * 首次使用引导，也是播放体检：同一页、同一套检查。新装的还没走完是引导，走完了或者老用户打开是体检。
 * 设置页、命令面板的「播放体检」带着 ?check=1：跳过了引导、自己一样样配好的人，点进来也要是体检。from 是看完回哪一页。
 * 不套侧栏那层壳：第一次打开时里面什么都没有，侧栏十几个入口只会分心。
 */
export default function WelcomePage() {
  const router = useRouter();
  /** 还没设过管理密码时的用户名；null 是已经设过了 */
  const [gate, setGate] = useState<string | null>(null);
  const [overview, setOverview] = useState<SetupOverview | null>(null);
  const [problem, setProblem] = useState("");

  const enter = useCallback(async () => {
    setProblem("");
    try {
      setOverview(await api.setup.get());
    } catch (err) {
      setProblem(apiErrorMessage(err, "没读出来"));
    }
  }, []);

  useEffect(() => {
    void (async () => {
      const first = await api.auth.setupPending().catch(() => null);
      if (first?.pending) setGate(first.username);
      else if (getToken()) await enter();
      else router.replace(loginUrl());
    })();
  }, [enter, router]);

  if (gate !== null) {
    return (
      <Gate
        username={gate}
        onDone={() => {
          // 密码已经设好了，先收掉这一屏：后面现状没读出来的话，要看得见原因和「再试一次」
          setGate(null);
          void enter();
        }}
      />
    );
  }
  if (problem) {
    return (
      <main className="mx-auto mt-[18vh] max-w-sm space-y-3 px-4">
        <Problem>{problem}</Problem>
        <Button variant="outline" onClick={() => void enter()}>
          再试一次
        </Button>
      </main>
    );
  }
  return overview && <Journey initial={overview} />;
}

function Journey({ initial }: { initial: SetupOverview }) {
  const router = useRouter();
  const [overview, setOverview] = useState(initial);
  const [emby, setEmby] = useState<SetupEmby | null>(null);
  const [play, setPlay] = useState<SetupPlayState | null>(null);
  const [open, setOpen] = useState<StationKey | null>(null);
  /** 问 Emby 时出的错；连不上不算，那在 emby.check 里 */
  const [embyProblem, setEmbyProblem] = useState("");
  const [ready, setReady] = useState(false);
  /** 打开时定下来就不变：引导走完那一刻后端已经记成走完了，页面还要留在「接好了」 */
  const [checkup] = useState(() => initial.guide === "none" || initial.guide === "done" || new URLSearchParams(window.location.search).has("check"));
  /** 体检正在真访问网盘。慢的要几十秒，别的几站先摆出来，不陪着等 */
  const [visiting, setVisiting] = useState(checkup && usedAccounts(initial).length > 0);
  /** 什么时候接到播放器这一站的（毫秒）：从那时起直接连着 Emby 的设备才算连错端口。中途点开别的站看一眼不重新算 */
  const waitingSince = useRef(0);
  // 轮询撞上刚点的那一下时，慢的旧回应不能盖掉新的：核对 Emby 时它要是回得慢，能晚二十秒
  const [overviewTurn] = useState(latest);
  const [embyTurn] = useState(latest);

  /** 改了东西的接口直接回了现状：还在路上的旧的不要了 */
  const showOverview = useCallback(
    (next: SetupOverview) => {
      overviewTurn();
      setOverview(next);
    },
    [overviewTurn],
  );
  const loadOverview = useCallback(async (): Promise<SetupOverview> => {
    const mine = overviewTurn();
    const next = await api.setup.get();
    if (mine()) setOverview(next);
    return next;
  }, [overviewTurn]);
  /** 没核对成是 null */
  const loadEmby = useCallback(async (): Promise<SetupEmby | null> => {
    const mine = embyTurn();
    try {
      const next = await api.setup.emby();
      if (mine()) {
        setEmby(next);
        setEmbyProblem("");
      }
      return next;
    } catch (err) {
      if (mine()) setEmbyProblem(apiErrorMessage(err, "没能核对 Emby"));
      return null;
    }
  }, [embyTurn]);
  const loadPlay = useCallback(async () => {
    const waited = waitingSince.current ? Date.now() - waitingSince.current : 0;
    setPlay(await api.setup.play(checkup ? { waited: CHECKUP_WINDOW_MS, within: CHECKUP_WINDOW_MS } : { waited }));
  }, [checkup]);

  // 进来先把现状问一遍。播放器排在 Emby 后面：在放的片子是哪个任务的，要先核对过目录才认得出；Emby 没通就不用问了，等也是白等
  useEffect(() => {
    void (async () => {
      const found = initial.emby.hasKey ? await loadEmby() : null;
      if (found?.check.key.ok) await loadPlay().catch(() => {});
      setReady(true);
    })();
  }, [initial, loadEmby, loadPlay]);
  // 体检还要真访问一次网盘：账号存着的状态可能是几天前的
  useEffect(() => {
    if (!checkup) return;
    void Promise.all(usedAccounts(initial).map((a) => api.accounts.check(a.name).catch(() => {})))
      .then(loadOverview)
      .catch(() => {})
      .finally(() => setVisiting(false));
  }, [checkup, initial, loadOverview]);

  const stations = useMemo(() => {
    const all = stationsOf(overview, emby, play, !checkup, embyProblem);
    return visiting ? { ...all, drive: { state: "todo" as const, summary: "正在访问网盘…" } } : all;
  }, [overview, emby, play, checkup, visiting, embyProblem]);
  const finished = !checkup && ready && nextStation(stations) === null;

  // 正在做的这一站通了就展开下一站。只看「从没通变成通」：回头展开已经通了的那站，不能马上又给收起来
  const before = useRef<Stations | null>(null);
  useEffect(() => {
    // 体检等全部查完再展开：断在最前面的那一处才是该先修的
    if (!ready || visiting) return;
    const was = before.current;
    before.current = stations;
    const next = checkup ? checkupFocus(stations) : nextStation(stations);
    if (!was) setOpen(next);
    // 体检时都通了就留在原地，让人看见结果；引导走完了是收起来，下面换成「接好了」
    else if (open && was[open].state !== "ok" && stations[open].state === "ok" && (next || !checkup)) setOpen(next);
  }, [ready, visiting, checkup, stations, open]);

  // 展开了哪一站就把它带到眼前，焦点也跟过去：读屏和键盘用户才知道走到哪了
  useEffect(() => {
    if (!open) return;
    const timer = setTimeout(() => {
      const row = document.querySelector(`[data-station="${open}"]`);
      row?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      row?.querySelector("h2")?.focus({ preventScroll: true });
    }, 340);
    return () => clearTimeout(timer);
  }, [open]);

  const syncing = overview.tasks.some((t) => t.state === "running" || t.state === "queued");
  usePolling(loadOverview, 2000, { enabled: ready && syncing });
  // 没通的那几站，展没展开都看着：人是照着收起来的那一行字去改 compose、去放片的，弄好了页面自己要变
  const embyOk = stations.emby.state === "ok";
  usePolling(loadEmby, 5000, { enabled: ready && (open === "emby" || !embyOk) && embyUnsettled(overview, emby, embyProblem) });
  usePolling(loadPlay, 3000, { enabled: ready && !finished && (open === "play" || (embyOk && stations.play.state !== "ok")) });
  useEffect(() => {
    if (embyOk && !waitingSince.current) waitingSince.current = Date.now();
  }, [embyOk]);
  // 进来时 Emby 没通、没问过播放器的：通了马上问一次，不等下一轮
  useEffect(() => {
    if (ready && embyOk && !play) void loadPlay().catch(() => {});
  }, [ready, embyOk, play, loadPlay]);

  const leave = async () => {
    // 走完的、体检的不用记；没走完的记成「先不接」，以后打开不再自动进来
    if (!checkup && !finished) await api.setup.guide({ guide: "skipped" }).catch(() => {});
    // 体检是从设置页、命令面板点进来的，回原来的地方。不用 history.back()：从收藏夹打开的，上一页是别的网站
    router.push((checkup ? sitePath(new URLSearchParams(window.location.search).get("from")) : null) ?? "/home");
  };
  const changed = useCallback(async (): Promise<SetupOverview> => {
    const next = await loadOverview();
    if (next.emby.hasKey) await loadEmby();
    return next;
  }, [loadEmby, loadOverview]);

  const panel = (key: StationKey) => {
    switch (key) {
      case "drive":
        return <DrivePanel accounts={overview.accounts} onChanged={loadOverview} />;
      case "library":
        return overview.accounts.length > 0 ? (
          <LibraryPanel
            overview={overview}
            onChanged={(next) => {
              showOverview(next);
              // 新加的目录在 Emby 那边有没有媒体库，也得重新看
              if (next.emby.hasKey) void loadEmby();
            }}
          />
        ) : (
          <p className="text-sm text-muted-foreground">先把网盘连上。</p>
        );
      case "emby":
        return (
          <EmbyPanel
            overview={overview}
            emby={emby}
            problem={embyProblem}
            checkup={checkup}
            onConnected={async (next) => {
              // 换了一台的话，手上的核对结果是上一台的
              setEmby(null);
              setEmbyProblem("");
              showOverview(next);
              await loadEmby();
            }}
            onChanged={changed}
            // 挂载目录改了、写出来的 strm 没跟上：原因和「再试一次」都在片库目录那一站
            onSourceFailed={async (ids) => {
              if ((await changed()).tasks.some((t) => ids.includes(t.id) && t.state === "failed")) setOpen("library");
            }}
            onLeave={() => void leave()}
          />
        );
      case "play":
        return <PlayPanel overview={overview} emby={emby} play={play} checkup={checkup} />;
    }
  };

  const last = play?.last ?? (checkup ? null : overview.firstPlay);
  const current = nextStation(stations);
  // 引导里正在做的那一站收不起来；还没轮到的点不开：前面没通，展开了也没东西可做
  const actionOf = (key: StationKey, isOpen: boolean): string | undefined => {
    if (isOpen) return !checkup && key === current ? undefined : "收起";
    if (checkup) return (stations[key].state === "todo" ? MISSING_ACTIONS : CHECKUP_ACTIONS)[key];
    if (stations[key].state !== "todo") return GUIDE_ACTIONS[key];
    return key === current ? "接着做" : undefined;
  };
  return (
    <div className="min-h-screen bg-muted/50 [--gutter:3.75rem] [--node:2.125rem] sm:[--gutter:6.125rem] sm:[--node:2.375rem] dark:bg-background">
      <header className="mx-auto flex max-w-[55rem] items-center justify-between gap-3 px-3.5 py-5 sm:px-6">
        <span className="flex items-center gap-2.5 font-semibold">
          <Image src="/logo-128.png" alt="" width={28} height={28} unoptimized priority />
          OpenStrm
        </span>
        <span className="flex items-center gap-2">
          <ThemeToggle />
          <TextButton className="text-sm text-muted-foreground" onClick={() => void leave()}>
            {checkup || finished ? "回管理界面" : "先不接，进管理界面"}
          </TextButton>
        </span>
      </header>
      <main className="mx-auto max-w-[55rem] px-3.5 pt-3 pb-16 sm:px-6">
        <div className="mb-8 pl-[var(--gutter)]">
          <h1 className="text-[23px] leading-snug font-semibold tracking-tight sm:text-[27px]">{checkup ? "播放体检" : "把网盘接到 Emby"}</h1>
          <p className="mt-1.5 text-muted-foreground text-pretty">
            {checkup ? "从网盘到播放器挨个看一遍，断在哪就从哪修。" : "四处接通，就能在播放器里看网盘上的片子。做到一半可以关掉，回来接着做。"}
          </p>
        </div>
        {ready ? (
          <Wire
            stations={stations}
            open={open}
            actionOf={actionOf}
            onToggle={(key) => setOpen((now) => (now !== key ? key : checkup ? null : current))}
            direct={stations.play.state === "ok" && last?.direct === true && (finished || checkup)}
          >
            {panel}
          </Wire>
        ) : (
          <div className="pl-[var(--gutter)]">
            <Working>{checkup ? "正在挨个检查…" : "看看接到哪了…"}</Working>
          </div>
        )}
        {finished && <Finished play={last} />}
      </main>
      <div role="status" className="sr-only">
        {finished ? "接好了，第一部片放出来了" : open ? `${STATION_NAME[open]}，${checkup ? stations[open].summary : "做这一步"}` : ""}
      </div>
    </div>
  );
}
