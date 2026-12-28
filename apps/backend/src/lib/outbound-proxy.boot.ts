/**
 * 进程入口的第一条 import：在别的模块碰 axios 之前把出站代理装好（见 outbound-proxy.ts）。
 * 单独一个文件，是为了测试能 import outbound-proxy.ts 里的函数而不动全局的 axios。
 * 结果留给入口记进启动日志
 */
import { installOutboundProxy } from "./outbound-proxy.js";

export const outboundProxy = installOutboundProxy();
