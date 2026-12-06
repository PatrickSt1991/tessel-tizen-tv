/* keeper.js - compiles the FFmpeg core once and keeps the module alive, so that later workers compiling the same bytes reuse it */
self.onmessage=function(e){var t0=Date.now();WebAssembly.compile(e.data.wasm).then(function(mod){self.keep=mod;self.postMessage({type:'ready',ms:Date.now()-t0});},function(x){self.postMessage({type:'fail',msg:''+x});});};
