/**
 * 数据目录在宿主机上是哪个目录。容器里只看得见 /app/data，而要写进 Emby 那份 compose 的是宿主机上的路径。
 *
 * 从 /proc/self/mountinfo 看：挂载的来源写的是「文件系统里的路径」，不一定是宿主机上的完整路径
 * （NAS 的 /volume1 是单独一块盘，只看得到 /docker/openstrm/data）。拿得准的才给 host，拿不准的只给最后几段：
 * 在 Emby 那边找目录时用得上，不拿去给人抄。
 */
import fs from "node:fs";

export interface HostDir {
  /** 宿主机上的完整路径；拿不准是空串 */
  host: string;
  /** 路径的各段，前面可能缺一截 */
  tail: string[];
}

const segmentsOf = (p: string): string[] => p.split("/").filter(Boolean);
/** mountinfo 里空格、反斜杠这些写成三位八进制 */
const unescape = (s: string): string => s.replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(parseInt(oct, 8)));

interface Mount {
  device: string;
  root: string;
  at: string;
  fsType: string;
  source: string;
}

function parseLine(line: string): Mount | null {
  // 36 35 98:0 /docker/data /app/data rw,noatime master:1 - ext4 /dev/root rw
  const [left, right] = line.split(" - ");
  const l = left?.split(" ") ?? [];
  const r = right?.split(" ") ?? [];
  if (l.length < 5 || r.length < 2) return null;
  return { device: l[2]!, root: unescape(l[3]!), at: unescape(l[4]!), fsType: r[0]!, source: unescape(r[1]!) };
}

/** 纯函数：dir 在 mountinfo 描述的这个环境里，对应宿主机的哪个目录 */
export function hostDirOf(mountinfo: string, dir: string): HostDir {
  const mounts = mountinfo.split("\n").map(parseLine).filter((m): m is Mount => m !== null);
  const under = (at: string): boolean => at === "/" || dir === at || dir.startsWith(`${at}/`);
  // 同一个位置可能挂了两层，后面的盖住前面的
  const mount = mounts.filter((m) => under(m.at)).reduce<Mount | null>((best, m) => (!best || m.at.length >= best.at.length ? m : best), null);
  if (!mount) return { host: dir, tail: segmentsOf(dir) };
  const rest = segmentsOf(mount.at === "/" ? dir : dir.slice(mount.at.length));
  if (mount.at === "/") {
    // 容器里没单独挂出来的目录，宿主机上没有对应的地方；不是容器的话，它自己就是
    return mount.fsType === "overlay" ? { host: "", tail: [] } : { host: dir, tail: rest };
  }
  const tail = [...segmentsOf(mount.root), ...rest];
  // Docker Desktop：macOS 的来源写着从哪个顶层目录共享进来的，Windows 的来源就是盘符
  const mac = /^\/run\/host_mark\/(.+)$/.exec(mount.source);
  if (mac) return { host: `/${[...segmentsOf(mac[1]!), ...tail].join("/")}`, tail: [...segmentsOf(mac[1]!), ...tail] };
  const windows = /^([a-z]:)\\?$/i.exec(mount.source);
  if (windows) return { host: `${windows[1]}\\${tail.join("\\")}`, tail };
  // Docker 给每个容器挂的 /etc/hosts 就在宿主机的 /var/lib/docker 下：它的来源写全了，说明那块盘挂在宿主机的根上，
  // 我们的目录和它在同一块盘，来源写的就是完整路径
  const hosts = mounts.find((m) => m.at === "/etc/hosts");
  const whole = hosts?.device === mount.device && hosts.root.startsWith("/var/lib/");
  return { host: whole ? `/${tail.join("/")}` : "", tail };
}

export function dataDirOnHost(dataDir: string): HostDir {
  let mountinfo: string;
  try {
    mountinfo = fs.readFileSync("/proc/self/mountinfo", "utf8");
  } catch {
    // 不是 Linux（本地开发）：没有容器这一层
    return { host: dataDir, tail: segmentsOf(dataDir) };
  }
  return hostDirOf(mountinfo, dataDir);
}
