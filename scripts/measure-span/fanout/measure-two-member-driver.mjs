#!/usr/bin/env node
// Two-host adaptation of lane-c's direct member fan-out. Each 20-vCPU native
// guest runs the selected fabric-span binary directly. One copy is local on
// origin host and the other is forced through Span placement to peer. Both drive the
// member protocol with the same credit-bound stream and credential burst.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile, copyFile, cp } from 'node:fs/promises';
import { join } from 'node:path';
import { hostProbe } from './host-probe.mjs';
import { stagingDirectory } from '../../../packages/cli/src/staging.ts';
import { peerCleanedUp, peerJoinCommand } from '../../peer-staging.mjs';

const parse = argv => { const o={}; for(let i=0;i<argv.length;i++){if(!argv[i].startsWith('--'))continue;const k=argv[i].slice(2),v=argv[i+1]; if(v===undefined||v.startsWith('--'))o[k]=true; else {o[k]=v;i++;}} return o; };
const a=parse(process.argv.slice(2));
for(const k of ['build','peer-build','peer-ssh','out','label','round','variant','starters','origin-listen','peer-listen','home','agent']) if(a[k]===undefined) throw new Error(`missing --${k}`);
const cli=join(a.build,'packages/cli/dist/cli/main.mjs');

const hostLoad = () => ({ at:new Date().toISOString(), origin:hostProbe(a.build), peer:hostProbe(a['peer-build'], a['peer-ssh']) });

function driverProblem(report, spawns) {
  if (report?.readError) return report.readError;
  if (!report || !Array.isArray(report.failures)) return 'missing failure report';
  if (report.failures.length) return report.failures.join('; ');
  const rows = report.spawnTimesMs;
  if (report.spawns !== spawns || !Array.isArray(rows) || rows.length !== spawns) return 'missing child outcomes';
  const pending = new Set(Array.from({ length: spawns }, (_, i) => `p${i}`));
  for (const row of rows) {
    if (!pending.delete(row?.id) || row.status !== 0 || row.signal != null || row.error != null) {
      return `unsuccessful or unexpected child outcome: ${row?.id}`;
    }
  }
}

const imageDir=join(a.build,'build/native-vm/arm64');
const home=a.home;
const scratch=await mkdtemp(join(await stagingDirectory(home,'measure-two-member'),'run-'));
const share=join(scratch,'share');
const processes = [];
let peer;
let interrupted = false;
async function stopPeer() {
  peer.child.stdin.end();
  const timer = setTimeout(() => peer.child.kill('SIGKILL'), 20_000);
  return await peer.done.finally(() => clearTimeout(timer));
}

function interrupt() {
  interrupted = true;
  peer?.child.stdin.end();
  for (const { child } of processes) if (child !== peer?.child) child.kill('SIGTERM');
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => {
  process.exitCode = 1;
  interrupt();
});

function start(command, argv, options, { label, pattern, timeout } = {}) {
  if (interrupted) throw new Error('Interrupted');
  const child = spawn(command, argv, options);
  child.stdin?.on('error', () => {});
  let stdout = '', stderr = '', reports = '';
  const ready = Promise.withResolvers();
  if (pattern) ready.promise.catch(() => {});
  const done = new Promise((resolve, reject) => {
    child.on('error', error => { if (pattern) ready.reject(error); reject(error); });
    child.once('close', (code, signal) => {
      if (pattern) ready.reject(new Error(`${label} exit ${code ?? signal} ${stderr}${stdout}`));
      resolve({ code, signal, stdout, stderr, reports });
    });
  });
  done.catch(() => {});
  child.stdout.setEncoding('utf8').on('data', data => {
    stdout += data;
    if (pattern?.test(stdout)) ready.resolve();
  });
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
  child.stdio[3]?.setEncoding('utf8').on('data', data => { reports += data; });
  const waitReady = () => {
    const timer = setTimeout(() => ready.reject(new Error(`${label} timeout ${stderr}${stdout}`)), timeout);
    return ready.promise.finally(() => clearTimeout(timer));
  };
  const invocation = { child, done, waitReady };
  processes.push(invocation);
  return invocation;
}
try {
await mkdir(join(share,'measure-span'),{recursive:true}); await mkdir(a.out,{recursive:true});
await copyFile(join(a.build,'scripts/measure-span/fanout/dist/fanout-driver'), join(share,'measure-span','fanout-driver'));
await copyFile(a.agent, join(share,'measure-span',`fabric-span-${a.variant}`));
await writeFile(join(share,'measure-span','short.sh'), await readFile(new URL('./short.sh',import.meta.url)),{mode:0o755});
const agentSha=createHash('sha256').update(await readFile(a.agent)).digest('hex');
const id=randomUUID().slice(0,8), originName=`t-a-${id}`, peerName=`t-b-${id}`, fabricName=`t-${id}`;
const loadBefore=hostLoad();
const env={...process.env,FABRIC_HOME:home,FABRIC_NATIVE_IMAGE_DIR:imageDir};
const fabric = (argv, readiness, stdio = ['ignore', 'pipe', 'pipe']) => start(process.execPath, [cli, ...argv], { env, stdio }, readiness);
const runCli = argv => fabric(argv).done;
const providerReady = /^Fabric .* at https:\/\//m;
await fabric(['up', '--fabric-name', fabricName, '--name', originName, '--listen', `${a['origin-listen']}:0`, '--no-announce'],
  { label: 'up', pattern: providerReady, timeout: 90_000 }).waitReady();
await fabric(['share', share, '--as', fabricName, '--allow-all-members', '--ttl', '8h'],
  { label: 'share', pattern: /Exporting /, timeout: 20_000 }).waitReady();
const invite = join(scratch, 'invite');
const issued = await runCli(['invite', '--out', invite]);
if (issued.code !== 0) throw new Error(issued.stderr);
const encodedInvite = (await readFile(invite)).toString('base64');
await rm(invite);
const command = peerJoinCommand({ build: a['peer-build'], node: a['peer-node'], cli: 'packages/cli/dist/cli/main.mjs',
  label: 'measure-two-member', imageDir: 'build/native-vm/arm64', name: peerName, listen: `${a['peer-listen']}:0` });
peer = start('ssh', ['-o', 'IdentityAgent=none', '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=5',
  '-o', 'ServerAliveCountMax=2', '--', a['peer-ssh'], command], { stdio: ['pipe', 'pipe', 'pipe'] },
  { label: 'peer', pattern: providerReady, timeout: 90_000 });
peer.child.stdin.write(encodedInvite + '\n');
await peer.waitReady();
const recordPath=join(a.out,`records-${a.label}-${a.round}.jsonl`);
const n=a.n ?? 64;
const agentName=`fabric-span-${a.variant}`;
const script=`set -eu
cd /work/measure-span
chmod +x ./${agentName} ./fanout-driver ./short.sh
# The origin copy must stay on origin host. The second driver is the outer process
# explicitly placed on peer; inside the driver every nested member and child is
# marked local so this measurement does not recursively redistribute the burst.
FABRIC_SPAN=local FANOUT_CPUS=20 FANOUT_STARTERS=${a.starters} /work/measure-span/fanout-driver /work/measure-span/${agentName} /work/measure-span/short.sh ${n} > driver-origin-${a.label}-${a.round}.json 2>driver-origin-${a.label}-${a.round}.err &
origin_pid=$!
FABRIC_SPAN=remote FANOUT_CPUS=20 FANOUT_STARTERS=${a.starters} /work/measure-span/fanout-driver /work/measure-span/${agentName} /work/measure-span/short.sh ${n} > driver-peer-${a.label}-${a.round}.json 2>driver-peer-${a.label}-${a.round}.err &
peer_pid=$!
fail=0
wait $origin_pid || fail=1
wait $peer_pid || fail=1
exit $fail
`;
const t0=performance.now();
const result=await fabric(['span','--report-fd','3','--provider',originName,'--provider',peerName,'--origin',originName,'--backend','native-vm','--cpus','20','--memory-mib','4096','--deadline','300s','--mount',`${fabricName}:/work`,'--record',recordPath,'--','/bin/sh','-ec',script],undefined,['ignore','pipe','pipe','pipe']).done;
const wallMs=performance.now()-t0;
const receiptLine=result.reports.split('\n').find(x=>x.startsWith('fabric: receipt ')); let receipt=null; try{receipt=JSON.parse(receiptLine?.slice(16)??'null')}catch{}
const records=await readFile(recordPath,'utf8').then(t=>t.trim().split('\n').filter(Boolean).map(JSON.parse)).catch(()=>[]);
// The runner removes its scratch directory only after reading files. Keep this
// process alive long enough by reading immediately from the share path.
const readShared=async name=>readFile(join(share,'measure-span',name),'utf8').then(JSON.parse).catch(async e=>({readError:String(e), raw:(await readFile(join(share,'measure-span',name)).catch(()=>Buffer.alloc(0))).toString('utf8').slice(0,4000)}));
const originDriver=await readShared(`driver-origin-${a.label}-${a.round}.json`);
const peerDriver=await readShared(`driver-peer-${a.label}-${a.round}.json`);
const loadAfter=hostLoad();
const errors = result.code === 0 ? [] : [`Span CLI exit: ${result.code ?? 'signal'}`];
for (const [side, report] of [['origin', originDriver], ['peer', peerDriver]]) {
  const problem = driverProblem(report, Number(n));
  if (problem !== undefined) errors.push(`${side} driver: ${problem}`);
}
const peerExit = await stopPeer();
if (!peerCleanedUp(peerExit)) errors.push(`Peer shutdown failed (${peerExit.code ?? peerExit.signal}): ${peerExit.stderr.trim()}`);
const code = errors.length ? 1 : 0;
const payload={version:8,label:a.label,round:Number(a.round),variant:a.variant,starters:Number(a.starters),spawns:Number(n),commit:a.commit??null,hostLoadBefore:loadBefore,hostLoadAfter:loadAfter,agentSha256:agentSha,fanoutDriverSha256:createHash('sha256').update(await readFile(join(a.build,'scripts/measure-span/fanout/dist/fanout-driver'))).digest('hex'),at:new Date().toISOString(),wallMs,code,cliCode:result.code,errors,originDriver,peerDriver,receipt,records,stdout:result.stdout,stderr:result.stderr,scratch};
await writeFile(join(a.out,`two-member-${a.label}-${a.round}.json`),JSON.stringify(payload,null,2)+'\n');
console.log(JSON.stringify(code ? {label:a.label,round:a.round,code,errors} : {label:a.label,round:a.round,code,wallMs,origin:{host:originDriver.hostname,boot:originDriver.bootId,fanoutMs:originDriver.fanoutMs,p50:originDriver.spawnToExitMs?.p50,maxGap:originDriver.stream?.maxGapMs,failures:originDriver.failures},peer:{host:peerDriver.hostname,boot:peerDriver.bootId,fanoutMs:peerDriver.fanoutMs,p50:peerDriver.spawnToExitMs?.p50,maxGap:peerDriver.stream?.maxGapMs,failures:peerDriver.failures},receiptHosts:receipt?.members?.map(m=>m.provider.name)}));
if (code !== 0) process.exitCode = code;
} finally {
  interrupt();
  let escalated = false;
  const timer = setTimeout(() => {
    for (const { child } of processes) {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) continue;
      escalated = true;
      child.kill('SIGKILL');
    }
  }, 20_000);
  const settled = await Promise.allSettled(processes.map(({ done }) => done)).finally(() => clearTimeout(timer));
  try {
    if (processes.length) {
      await writeFile(join(a.out, `scratch-${a.label}-${a.round}.txt`), scratch + '\n');
      await cp(join(share, 'measure-span'), join(a.out, `shared-${a.label}-${a.round}`), { recursive: true }).catch(() => {});
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  if (escalated || settled.some(result => result.status === 'rejected')) process.exitCode = 1;
}
