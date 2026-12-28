import fs from 'node:fs';
const b = new Uint8Array(fs.readFileSync(process.argv[2])); const insns = Number(process.argv[3]);
const names = {0x20:'local.get',0x21:'local.set',0x22:'local.tee',0x41:'i32.const',0x42:'i64.const',0x28:'i32.load',0x29:'i64.load',0x2c:'i32.load8_s',0x2d:'i32.load8_u',0x2e:'i32.load16_s',0x2f:'i32.load16_u',0x30:'i64.load8_s',0x31:'i64.load8_u',0x32:'i64.load16_s',0x33:'i64.load16_u',0x34:'i64.load32_s',0x35:'i64.load32_u',0x36:'i32.store',0x37:'i64.store',0x3a:'i32.store8',0x3b:'i32.store16',0x3c:'i64.store8',0x3d:'i64.store16',0x3e:'i64.store32',0x02:'block',0x03:'loop',0x04:'if',0x05:'else',0x0b:'end',0x0c:'br',0x0d:'br_if',0x0e:'br_table',0x10:'call',0x11:'call_indirect',0x12:'return_call',0x13:'return_call_indirect',0x0f:'return',0x1a:'drop',0x1b:'select',0x23:'global.get',0x24:'global.set',0x50:'i64.eqz',0x51:'i64.eq',0x52:'i64.ne',0x53:'i64.lt_s',0x54:'i64.lt_u',0x55:'i64.gt_s',0x56:'i64.gt_u',0x5a:'i64.ge_u',0x45:'i32.eqz',0x46:'i32.eq',0x47:'i32.ne',0x71:'i32.and',0x72:'i32.or',0x7c:'i64.add',0x7d:'i64.sub',0x7e:'i64.mul',0x83:'i64.and',0x84:'i64.or',0x85:'i64.xor',0x86:'i64.shl',0x87:'i64.shr_s',0x88:'i64.shr_u',0xa7:'i32.wrap',0xac:'i64.extend_s',0xad:'i64.extend_u',0x6a:'i32.add',0x01:'nop',0x00:'unreachable'};
const leb=(p)=>{let r=0n,s=0n,x;do{x=b[p++];r|=BigInt(x&127)<<s;s+=7n}while(x&128);return [Number(r),p]};
const skip=(p)=>{while(b[p++]&128);return p};
const cnt: Record<string, number> = {}, memOff: Record<string, number> = {}; let total=0;
const fb=[];
for(let i=8;i<b.length;){const id=b[i];const [n,j]=leb(i+1);const end=j+n;i=end;if(id!==10)continue;let [count,p]=leb(j);for(let k=0;k<count;k++){const [size,q]=leb(p);const fend=q+size;p=q;let [nl,r]=leb(p);p=r;for(let l=0;l<nl;l++){p=skip(p);p++;}fb.push([p,fend]);p=fend;}}
for(const [s0,fend] of fb){let p=s0;while(p<fend){const op=b[p++];total++;let nm=names[op]??('op'+op.toString(16));
 if(op===0xfc||op===0xfd||op===0xfe){const [sub,q]=leb(p);p=q;nm=op.toString(16)+'.'+sub; if(op===0xfd){ if(sub<=11||sub===92||sub===93){p=skip(skip(p));} else if(sub===12||sub===13)p+=16; else if(sub>=21&&sub<=34)p+=1; else if(sub>=84&&sub<=91){p=skip(skip(p))+1;}} else if(op===0xfc){ if(sub===8||sub===10||sub===12||sub===14)p=skip(skip(p)); else if(sub>=9)p=skip(p);} else {if(sub===3)p+=1;else p=skip(skip(p));} cnt[nm]=(cnt[nm]||0)+1; continue;}
 if(op>=0x02&&op<=0x04){const t=b[p];p=(t===0x40||(t>=0x6f&&t<=0x7f)||t===0x7b)?p+1:skip(p);}
 else if(op===0x0c||op===0x0d||op===0x10||op===0x12||(op>=0x20&&op<=0x26)||op===0xd2||op===0x3f||op===0x40)p=skip(p);
 else if(op===0x0e){const [c,q]=leb(p);p=q;for(let t=0;t<=c;t++)p=skip(p);}
 else if(op===0x11||op===0x13)p=skip(skip(p));
 else if(op===0x1c){const [c,q]=leb(p);p=q+c;}
 else if(op>=0x28&&op<=0x3e){p=skip(p);const [off,q]=leb(p);p=q;const k=nm+' off='+(off<1024?off:off<4096?'1k-4k':off<65536?'4k-64k':'big');memOff[k]=(memOff[k]||0)+1;}
 else if(op===0x41||op===0x42)p=skip(p);else if(op===0x43)p+=4;else if(op===0x44)p+=8;else if(op===0xd0)p+=1;
 cnt[nm]=(cnt[nm]||0)+1;}}
console.log('total wasm ops',total,'per guest insn',(total/insns).toFixed(1),'funcs',fb.length);
const top=Object.entries(cnt).sort((a,b)=>b[1]-a[1]).slice(0,22);
console.log(top.map(([k,v])=>`${k} ${(v/insns).toFixed(2)}`).join('\n'));
console.log('--- memory ops by offset class (per insn)');
console.log(Object.entries(memOff).sort((a,b)=>b[1]-a[1]).slice(0,24).map(([k,v])=>`${k} ${(v/insns).toFixed(3)}`).join('\n'));
