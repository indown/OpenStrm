"use client";

import { useEffect, useRef, useState } from "react";
import { Cloud, Folder, Play, Server, type LucideIcon } from "lucide-react";
import { STATION_NAME, STATIONS, type Station, type StationKey } from "@/lib/setup";
import { cn } from "@/lib/utils";
import { TextButton } from "./bits";

const ICON: Record<StationKey, LucideIcon> = { drive: Cloud, library: Folder, emby: Server, play: Play };

interface WireProps {
  stations: Record<StationKey, Station>;
  /** 展开着的那一站 */
  open: StationKey | null;
  /** 这一站右边的动作叫什么：收着的是打开它，开着的是收起；不给就点不了 */
  actionOf: (key: StationKey, open: boolean) => string | undefined;
  onToggle: (key: StationKey) => void;
  /** 片子是从网盘直接到播放器的：在最左边画一根绕开中间两站的线 */
  direct: boolean;
  children: (key: StationKey) => React.ReactNode;
}

/**
 * 一根线从网盘接到播放器。线段亮不亮说的是这一站真的接没接通，不是走到第几步，所以引导和体检用同一根。
 */
export function Wire({ stations, open, actionOf, onToggle, direct, children }: WireProps) {
  const wire = useRef<HTMLOListElement>(null);
  return (
    <ol ref={wire} className="relative">
      {direct && <DirectLine wire={wire} />}
      {STATIONS.map((key, i) => {
        const { state, summary } = stations[key];
        const Icon = ICON[key];
        const isOpen = open === key;
        const action = actionOf(key, isOpen);
        return (
          <li key={key} data-station={key} data-state={state} className="relative min-h-[4.5rem] pb-8 pl-[var(--gutter)] last:pb-0">
            <span
              data-node
              className={cn(
                "absolute top-0 left-[calc(var(--gutter)-var(--node)-1rem)] z-[2] grid size-[var(--node)] place-items-center rounded-full border-[1.5px] transition-colors duration-300 sm:left-[calc(var(--gutter)-var(--node)-1.5rem)] [&_svg]:size-[18px]",
                state === "ok" && "border-brand bg-brand text-white dark:text-brand-foreground",
                state === "broken" && "border-destructive bg-destructive text-white",
                state === "todo" && (isOpen ? "border-brand bg-card text-brand ring-[5px] ring-brand/15" : "border-dashed border-muted-foreground/40 bg-card text-muted-foreground"),
              )}
            >
              <Icon aria-hidden />
            </span>
            {i < STATIONS.length - 1 && <span className="welcome-seg" data-lit={state === "ok"} aria-hidden />}
            <div className="flex min-h-[var(--node)] flex-wrap items-baseline gap-x-3.5 gap-y-1 pt-1.5">
              <h2 tabIndex={-1} className={cn("text-[17px] font-medium outline-none", state === "todo" && !isOpen && "text-muted-foreground")}>
                {STATION_NAME[key]}
              </h2>
              {(!isOpen || state !== "todo") && <p className={cn("text-sm [overflow-wrap:anywhere]", state === "broken" ? "text-destructive" : "text-muted-foreground")}>{summary}</p>}
              {action && (
                <TextButton className="text-sm sm:ml-auto" aria-expanded={isOpen} onClick={() => onToggle(key)}>
                  {action}
                </TextButton>
              )}
            </div>
            {isOpen && (
              <div className="welcome-open grid">
                <div className="min-h-0 overflow-hidden">
                  <div className="mt-3 space-y-5 rounded-xl border bg-card p-4 sm:p-5">{children(key)}</div>
                </div>
              </div>
            )}
          </li>
        );
      })}
    </ol>
  );
}

/** 直链：第一部片放出来时才画。整页只有这一处动画是给人看的 */
function DirectLine({ wire }: { wire: React.RefObject<HTMLOListElement | null> }) {
  const [path, setPath] = useState("");
  const line = useRef<SVGPathElement>(null);
  const flow = useRef<SVGPathElement>(null);
  const drawn = useRef(false);

  useEffect(() => {
    const ol = wire.current;
    if (!ol) return;
    const measure = () => {
      const box = ol.getBoundingClientRect();
      const nodes = [...ol.querySelectorAll<HTMLElement>("[data-node]")].map((n) => n.getBoundingClientRect());
      const [from, to] = [nodes[0], nodes[nodes.length - 1]];
      if (!from || !to) return;
      const x = from.left - box.left + 2;
      const [y1, y2] = [from, to].map((r) => r.top - box.top + r.height / 2) as [number, number];
      // 往左让出来的距离跟着留白走：窄屏只有十几个像素
      const left = Math.max(4, x - (x > 30 ? 24 : 12));
      const r = Math.min(16, x - left);
      setPath(`M${x} ${y1} H${left + r} Q${left} ${y1} ${left} ${y1 + r} V${y2 - r} Q${left} ${y2} ${left + r} ${y2} H${x}`);
    };
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(ol);
    return () => watch.disconnect();
  }, [wire]);

  // 从网盘画到播放器，画完光点才开始走；系统要求减少动态效果的直接画好
  useEffect(() => {
    if (!path || drawn.current || !line.current || !flow.current) return;
    drawn.current = true;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const length = line.current.getTotalLength();
    const draw = line.current.animate(
      [
        { strokeDasharray: `${length}`, strokeDashoffset: `${length}` },
        { strokeDasharray: `${length}`, strokeDashoffset: "0" },
      ],
      { duration: 1100, easing: "cubic-bezier(.4, 0, .2, 1)" },
    );
    const dots = flow.current;
    dots.style.opacity = "0";
    draw.onfinish = () => {
      dots.style.opacity = "";
    };
  }, [path]);

  return (
    <svg className="pointer-events-none absolute inset-y-0 left-0 z-[1] h-full w-[var(--gutter)] overflow-visible fill-none stroke-brand" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path ref={line} d={path} strokeWidth={3} />
      <path ref={flow} d={path} strokeWidth={7} className="welcome-flow" />
    </svg>
  );
}
