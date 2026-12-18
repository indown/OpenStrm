/**
 * 播放代理和 Emby 的端口。管理端和代理两个进程都要用，取法只写在这里一份。
 *
 * 在容器里只看得见自己听的端口，映射到宿主机上是几号看不见，靠 compose 用环境变量告诉我们。
 */

/** 没写、写错了是 null。compose 的端口映射只绑某个地址时写成 127.0.0.1:8096，同一个变量也会这样传进来，取后面的端口 */
function envPort(name: string): number | null {
  const port = Number(process.env[name]?.split(":").pop());
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

/** 播放代理自己听的 */
export const proxyPort = (): number => envPort("PROXY_PORT") ?? 8091;

/** 播放代理在宿主机上映射成了几号；没说是 null */
export const mappedPlayerPort = (): number | null => envPort("PLAYER_PORT");

/** 一起装的那台 Emby 在宿主机上映射成了几号；不是一起装的是 null */
export const mappedEmbyPort = (): number | null => envPort("EMBY_PORT");
