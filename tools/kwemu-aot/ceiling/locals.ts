import fs from 'node:fs'; const b=new Uint8Array(fs.readFileSync(process.argv[2]));
const leb=(p)=>{let r=0n,s=0n,x;do{x=b[p++];r|=BigInt(x&127)<<s;s+=7n}while(x&128);return [Number(r),p]}; const skip=(p)=>{while(b[p++]&128);return p};
const hist={}; let tot=0, n=0, v128=0, sz=[];
for(let i=8;i<b.length;){const id=b[i];const [len,j]=leb(i+1);const end=j+len;i=end;if(id!==10)continue;let [count,p]=leb(j);for(let k=0;k<count;k++){const [size,q]=leb(p);const fend=q+size;p=q;let [nl,r]=leb(p);p=r;let loc=0,vv=0;for(let l=0;l<nl;l++){const [c,q2]=leb(p);p=q2;const t=b[p++];loc+=c;if(t===0x7b)vv+=c;}tot+=loc;v128+=vv;n++;sz.push(size);p=fend;}}
console.log('functions',n,'avg locals',(tot/n).toFixed(1),'avg v128 locals',(v128/n).toFixed(1),'avg body bytes',(sz.reduce((a,x)=>a+x,0)/n).toFixed(0));
