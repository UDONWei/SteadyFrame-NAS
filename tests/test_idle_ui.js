const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
let list=[],timers=new Map(),serial=0,requests=[],active=0,maxActive=0,listeners={};
const element=()=>({value:'',hidden:false,disabled:false,children:[],style:{setProperty(){}},append(child){this.children.push(child)},replaceChildren(){this.children=[]},pause(){},setAttribute(){},setCustomValidity(){},setPointerCapture(){},getBoundingClientRect(){return {x:0,y:0,left:0,top:0,width:1000,height:500}},getContext(){return {clearRect(){},drawImage(){},fillRect(){},strokeRect(){},getImageData(x,y,w,h){return {data:new Uint8ClampedArray(w*h*4)}},putImageData(){}}}});
const elements=new Map();
const document={hidden:false,getElementById(id){if(!elements.has(id))elements.set(id,element());return elements.get(id)},createElement:element,addEventListener(name,fn){listeners[name]=fn}};
const context=vm.createContext({document,Image:class{},console,confirm:()=>false,queueMicrotask,
 setTimeout(fn){const id=++serial;timers.set(id,fn);return id},clearTimeout(id){timers.delete(id)},
 async fetch(url){requests.push(url);if(url==='/api/jobs'){active++;maxActive=Math.max(maxActive,active);await new Promise(r=>setImmediate(r));active--;}
 return {ok:true,json:async()=>url==='/api/jobs'?list:url.startsWith('/api/files')?[]:url==='/api/health'?{version:'99.4.2'}:{default:'/exports',description:'test'}};}});
for (const name of ['editor.js','app.js']) {
 vm.runInContext(fs.readFileSync('app/web/'+name,'utf8'),context);
}
const settle=async()=>{for(let i=0;i<12;i++)await new Promise(r=>setImmediate(r));};
(async()=>{
 await settle();assert.equal(timers.size,0);assert.equal(requests.filter(x=>x==='/api/jobs').length,1);
 assert.equal(elements.get('appVersion').textContent,'v99.4.2');
 assert.equal(elements.get('appVersion').hidden,false);
 vm.runInContext(`
  selected = photoId = 'fixture';
  photo.naturalWidth = 640;
  photo.naturalHeight = 360;
  $('zoom').value = 2;
  startCrop({clientX: 500, clientY: 250, pointerId: 1});
  $('cropSource').onpointerup({clientX: 900, clientY: 170, pointerId: 1});
 `,context);
 assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(previewCrop().map(v=>Math.round(v*100)))',context)),[50,9,50,50]);
 vm.runInContext(`
  startCrop({clientX: 290, clientY: 100, pointerId: 3});
  $('cropSource').onpointerup({clientX: 695, clientY: 425, pointerId: 3});
  $('zoom').value = 4;
  $('zoom').oninput();
  $('hue').value = -42;
  $('hue').oninput();
  videoDuration = 10;
  $('seekTime').value = 2;
  $('markIn').onclick();
  $('seekTime').value = 6;
  $('markOut').onclick();
  selected = photoId = null;
 `,context);
 assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(previewCrop().map(v=>Math.round(v*100)))',context)),[63,22,25,25]);
 assert.equal(elements.get('zoomValue').textContent,'4.00×');
 assert.equal(elements.get('hueValue').textContent,'-42°');
 assert.equal(elements.get('clipStart').value,2);
 assert.equal(elements.get('clipEnd').value,6);
 vm.runInContext('poll();poll();poll()',context);await settle();assert.equal(maxActive,1);assert.equal(timers.size,0);
 list=[
  {id:'x',path:'bird/a.mp4',state:'done',message:'test',progress:100},
  {id:'y',path:'bird/child/b.mp4',state:'running',message:'test',progress:10},
  {id:'z',path:'bird2/c.mp4',state:'done',message:'test',progress:100},
  {id:'w',path:'root.mp4',state:'done',message:'test',progress:100},
 ];
 await vm.runInContext("browse('bird')",context);
 vm.runInContext('poll()',context);await settle();assert.equal(timers.size,1);
 assert.equal(elements.get('jobs').children.length,1);
 assert.match(elements.get('jobs').children[0].children[0].textContent,/^bird\/a\.mp4/);
 await vm.runInContext("browse('bird/child')",context);
 assert.match(elements.get('jobs').children[0].children[0].textContent,/^bird\/child\/b\.mp4/);
 await vm.runInContext("browse('')",context);
 assert.equal(elements.get('jobs').children.length,4);
 document.hidden=true;listeners.visibilitychange();assert.equal(timers.size,0);
 const count=requests.length;vm.runInContext('poll()',context);await settle();assert.equal(requests.length,count);
 list=[];document.hidden=false;listeners.visibilitychange();await settle();assert.equal(timers.size,0);
 assert.equal(requests.filter(x=>x==='/api/health').length,1);
 console.log('Idle UI: no idle timers, no hidden polling, requests serialized, resumes once.');
})().catch(e=>{console.error(e);process.exitCode=1});
