var lines=[];
function out(s){lines.push(s);}
function putArgs(Core,args){
  var ptr=Core._malloc(args.length*4);
  args.forEach(function(s,i){
    var b=Core._malloc(s.length+1);
    if(Core.writeAsciiToMemory){Core.writeAsciiToMemory(s,b);}
    else{for(var j=0;j<s.length;j++)Core.HEAPU8[b+j]=s.charCodeAt(j);Core.HEAPU8[b+s.length]=0;}
    if(Core.setValue){Core.setValue(ptr+4*i,b,'i32');}else{Core.HEAP32[(ptr>>2)+i]=b;}
  });
  return ptr;
}
self.onmessage=function(e){
  var m=e.data, t0=Date.now();
  try{ importScripts('core/ffmpeg-core.js'); }catch(x){ self.postMessage({type:'fail',msg:'importScripts: '+x}); return; }
  self.postMessage({type:'status',msg:'Core script loaded'});
  createFFmpegCore({wasmBinary:m.wasm,print:out,printErr:out}).then(function(Core){
    self.postMessage({type:'status',msg:'Core initialised in '+(Date.now()-t0)+' ms'});
    if(m.input) Core.FS.writeFile('in.mkv',new Uint8Array(m.input));
    var rc=null, t1=Date.now();
    try{
      if(typeof Core._main!=='function'||typeof Core._malloc!=='function') throw new Error('Missing _main or _malloc');
      var args=['./ffmpeg','-nostdin','-y'].concat(m.args);
      rc=Core._main(args.length,putArgs(Core,args));
    }catch(x){
      if(x && typeof x.status==='number'){ rc=x.status; } else { self.postMessage({type:'fail',msg:'main: '+x,log:lines.slice(-100)}); return; }
    }
    var res={type:'done',rc:rc,ms:Date.now()-t1,log:lines.slice(-400)};
    if(m.output){ try{ var d=Core.FS.readFile(m.output); res.data=d.buffer; }catch(x){ res.readError=''+x; } }
    self.postMessage(res, res.data?[res.data]:[]);
  }).catch(function(x){ self.postMessage({type:'fail',msg:'init: '+x,log:lines.slice(-100)}); });
};
