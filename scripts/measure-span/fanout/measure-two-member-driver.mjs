#!/usr/bin/env node
// Two-host adaptation of lane-c's direct member fan-out. Each 20-vCPU native
// guest runs the selected fabric-span binary directly. One copy is local on
// origin host and the other is forced through Span placement to peer. Both drive the
// member protocol with the same credit-bound stream and credential burst.
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile, copyFile, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const parse = argv => { const o={}; for(let i=0;i<argv.length;i++){if(!argv[i].startsWith('--'))continue;const k=argv[i].slice(2),v=argv[i+1]; if(v===undefined||v.startsWith('--'))o[k]=true; else {o[k]=v;i++;}} return o; };
const a=parse(process.argv.slice(2));
for(const k of ['build','peer-build','peer-ssh','out','label','round','variant','starters','acer-listen','peer-listen','home','agent']) if(a[k]===undefined) throw new Error(`missing --${k}`);
const cli=join(a.build,'packages/cli/dist/cli/main.mjs');

const hostProbe = (label, build) => {
  const command = `set -e
printf 'host='; hostname
printf 'kernel='; uname -r
printf 'arch='; uname -m
printf 'pageSize='; getconf PAGESIZE
printf 'thp='; sed -n '1p' /sys/kernel/mm/transparent_hugepage/enabled 2>/dev/null || echo unknown
printf 'load='; cat /proc/loadavg
printf 'bootId='; cat /proc/sys/kernel/random/boot_id
printf 'onlineCpus='; nproc
printf 'image='; sha256sum '${build}/build/native-vm/arm64/Image' | cut -d' ' -f1
printf 'initramfs='; sha256sum '${build}/build/native-vm/arm64/initramfs.cpio.gz' | cut -d' ' -f1
printf 'manifest='; sha256sum '${build}/build/native-vm/arm64/manifest.json' | cut -d' ' -f1
`;
  try {
    const out = label === 'acer'
      ? execFileSync('bash', ['-lc', command], { encoding: 'utf8' })
      : execFileSync('ssh', ['-o','IdentityAgent=none','-o','BatchMode=yes','peer-host','bash','-lc',command], { encoding: 'utf8' });
    return Object.fromEntries(out.trim().split('\n').map(line => { const i=line.indexOf('='); return [line.slice(0,i), line.slice(i+1)]; }));
  } catch (error) { return { error: String(error?.message ?? error) }; }
};
const hostLoad = () => ({ at:new Date().toISOString(), acer:hostProbe('acer',a.build), gx:hostProbe('gx',a['peer-build']) });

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
const scratch=await mkdtemp(join(tmpdir(),'measure-two-member-'));
const share=join(scratch,'share'), home=a.home;
const processes = [];
try {
await mkdir(join(share,'measure-span'),{recursive:true}); await mkdir(home,{recursive:true}); await mkdir(a.out,{recursive:true});
await copyFile(join(a.build,'scripts/measure-span/fanout/dist/fanout-driver'), join(share,'measure-span','fanout-driver'));
await copyFile(a.agent, join(share,'measure-span',`fabric-span-${a.variant}`));
await writeFile(join(share,'measure-span','short.sh'), await readFile(new URL('./short.sh',import.meta.url)),{mode:0o755});
const agentSha=createHash('sha256').update(await readFile(a.agent)).digest('hex');
const id=randomUUID().slice(0,8), originName=`t-a-${id}`, peerName=`t-b-${id}`, fabricName=`t-${id}`;
const loadBefore=hostLoad();
const env={...process.env,FABRIC_HOME:home,FABRIC_NATIVE_IMAGE_DIR:imageDir};
const runCli=args=>new Promise((resolve,reject)=>{const p=spawn(process.execPath,[cli,...args],{env,stdio:['ignore','pipe','pipe']});let out='',err='';p.stdout.on('data',d=>out+=d);p.stderr.on('data',d=>err+=d);p.on('error',reject);p.on('close',code=>resolve({code,out,err}));});
const startUp=()=>{const p=spawn(process.execPath,[cli,'up','--fabric-name',fabricName,'--name',originName,'--listen',`${a['acer-listen']}:0`,'--no-announce'],{env,stdio:['ignore','pipe','pipe']});let out='',err='';const ready=new Promise((res,rej)=>{const t=setTimeout(()=>rej(new Error('up timeout '+err)),90000);p.stdout.on('data',d=>{out+=d;if(/^Fabric .* at https:\/\//m.test(out)){clearTimeout(t);res();}});p.stderr.on('data',d=>err+=d);p.on('close',c=>{clearTimeout(t);rej(new Error('up closed '+c+' '+err));});});return {p,ready};};
const origin=startUp(); processes.push(origin.p); await origin.ready;
const sharing=spawn(process.execPath,[cli,'share',share,'--as',fabricName,'--allow-all-members','--ttl','8h'],{env,stdio:['ignore','pipe','pipe']});
processes.push(sharing);
let shareOut='', shareErr='';
await new Promise((resolve,reject)=>{const t=setTimeout(()=>reject(new Error('share readiness '+shareErr+shareOut)),20000); sharing.stdout.setEncoding('utf8').on('data',d=>{shareOut+=d;if(/Exporting /.test(shareOut)){clearTimeout(t);resolve();}}); sharing.stderr.setEncoding('utf8').on('data',d=>shareErr+=d); sharing.on('close',c=>{clearTimeout(t);reject(new Error('share closed '+c+' '+shareErr+shareOut));});});
const invite=join(scratch,'invite'); const inv=await runCli(['invite','--out',invite]); if(inv.code) throw new Error(inv.err);
const b64=(await readFile(invite)).toString('base64');
const peerScript=`set -euo pipefail
d=$(mktemp -d); chmod 700 "$d"; printf '%s' '${b64}' | base64 -d >$d/i; chmod 600 "$d/i"
export PATH=$HOME/fabric-hw/node/bin:$PATH FABRIC_HOME=$d/h FABRIC_NATIVE_IMAGE_DIR=${a['peer-build']}/build/native-vm/arm64; mkdir -p $d/h; chmod 700 $d/h; cd ${a['peer-build']}
node packages/cli/dist/cli/main.mjs join --invite-file $d/i --name ${peerName} --listen ${a['peer-listen']}:0 --no-announce >$d/p.log 2>&1 & pid=$!
trap 'kill $pid 2>/dev/null||:; wait $pid 2>/dev/null||:; rm -rf $d' EXIT INT TERM HUP
for i in $(seq 1 180); do grep -q ' at https://' $d/p.log 2>/dev/null && { echo ready; sleep 900; exit 0; }; kill -0 $pid||{ cat $d/p.log; exit 1; }; sleep .5; done
cat $d/p.log; exit 1`;
const peer=spawn('ssh',['-o','IdentityAgent=none','-o','BatchMode=yes',a['peer-ssh'],'bash -s'],{stdio:['pipe','pipe','pipe']});
processes.push(peer);
let po='',pe='';peer.stdout.on('data',d=>po+=d);peer.stderr.on('data',d=>pe+=d);peer.stdin.end(peerScript);
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`peer timeout ${pe}${po}`)), 90_000);
  peer.stdout.on('data', () => {
    if (po.split('\n').includes('ready')) { clearTimeout(timer); resolve(); }
  });
  peer.on('error', error => { clearTimeout(timer); reject(error); });
  peer.on('close', code => { clearTimeout(timer); reject(new Error(`peer exit ${code} ${pe}${po}`)); });
});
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
const result=await runCli(['span','--provider',originName,'--provider',peerName,'--origin',originName,'--backend','native-vm','--cpus','20','--memory-mib','4096','--deadline','300s','--mount',`${fabricName}:/work`,'--record',recordPath,'--','/bin/sh','-ec',script]);
const wallMs=performance.now()-t0;
const receiptLine=result.err.split('\n').find(x=>x.startsWith('fabric: receipt ')); let receipt=null; try{receipt=JSON.parse(receiptLine?.slice(16)??'null')}catch{}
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
const code = errors.length ? 1 : 0;
const payload={version:8,label:a.label,round:Number(a.round),variant:a.variant,starters:Number(a.starters),spawns:Number(n),commit:a.commit??null,hostLoadBefore:loadBefore,hostLoadAfter:loadAfter,agentSha256:agentSha,fanoutDriverSha256:createHash('sha256').update(await readFile(join(a.build,'scripts/measure-span/fanout/dist/fanout-driver'))).digest('hex'),at:new Date().toISOString(),wallMs,code,cliCode:result.code,errors,originDriver,peerDriver,receipt,records,stdout:result.out,stderr:result.err,scratch};
await writeFile(join(a.out,`two-member-${a.label}-${a.round}.json`),JSON.stringify(payload,null,2)+'\n');
console.log(JSON.stringify(code ? {label:a.label,round:a.round,code,errors} : {label:a.label,round:a.round,code,wallMs,origin:{host:originDriver.hostname,boot:originDriver.bootId,fanoutMs:originDriver.fanoutMs,p50:originDriver.spawnToExitMs?.p50,maxGap:originDriver.stream?.maxGapMs,failures:originDriver.failures},peer:{host:peerDriver.hostname,boot:peerDriver.bootId,fanoutMs:peerDriver.fanoutMs,p50:peerDriver.spawnToExitMs?.p50,maxGap:peerDriver.stream?.maxGapMs,failures:peerDriver.failures},receiptHosts:receipt?.members?.map(m=>m.provider.name)}));
process.exitCode = code;
} finally {
for (const child of processes) child.kill('SIGTERM');
if (processes.length) {
await writeFile(join(a.out,`scratch-${a.label}-${a.round}.txt`), scratch + '\n');
await cp(join(share,'measure-span'), join(a.out,`shared-${a.label}-${a.round}`), {recursive:true}).catch(()=>{});
}
await rm(scratch,{recursive:true,force:true});
}
