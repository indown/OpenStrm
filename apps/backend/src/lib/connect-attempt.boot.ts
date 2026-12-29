/**
 * 进程入口的 import：一启动就把每个地址的连接等待放宽，把 axios 的域名解析换成会去掉用不上的 IPv6 地址的那个
 * （见 connect-attempt.ts）。要排在别的模块用 axios 之前，紧跟在 outbound-proxy.boot.ts 后面。
 * 单独一个文件，是为了测试能 import connect-attempt.ts 里的函数而不动全局的默认值。
 * 结果留给入口记进启动日志
 */
import { installReachableLookup, raiseConnectAttemptTimeout } from "./connect-attempt.js";

raiseConnectAttemptTimeout();

export const reachableLookup = installReachableLookup();
