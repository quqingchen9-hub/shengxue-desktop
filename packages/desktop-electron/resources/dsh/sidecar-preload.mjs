import { flushCompileCache } from 'node:module';

import { apply } from './opencode-session.mjs';

// 主进程给引擎设的 NODE_COMPILE_CACHE 在进程启动时已被 Node 读走、缓存已开启；
// 这里删掉，免得智能体跑的 shell 命令、node 脚本也把编译缓存写进应用目录
delete process.env.NODE_COMPILE_CACHE;
// Node 默认只在进程正常退出时把编译缓存落盘；引擎常驻、关机时也可能被直接杀掉，
// 启动完成后主动写一次（之后按需加载的模块在正常退出时补写）
for (const ms of [20_000, 120_000]) setTimeout(() => { try { flushCompileCache(); } catch { /* 缓存只是加速 */ } }, ms).unref();

apply();

// Windows cannot deliver SIGTERM through ChildProcess.kill(). The owned IPC
// channel asks this Node process to enter DSH's existing graceful signal path.
process.on('message', (message) => {
  if (message !== 'SIGTERM') return;
  if (process.connected) process.disconnect();
  process.emit('SIGTERM');
});
