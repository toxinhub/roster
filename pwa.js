(function(){
  'use strict';
  if(!('serviceWorker' in navigator)) return;

  var deferredInstallPrompt=null;
  var installButton=null;

  function isStandalone(){
    return window.matchMedia('(display-mode: standalone)').matches ||
      window.matchMedia('(display-mode: fullscreen)').matches ||
      navigator.standalone === true;
  }

  function addInstallButton(){
    if(isStandalone() || installButton || !deferredInstallPrompt) return;
    var actions=document.querySelector('.top-actions');
    if(!actions) return;
    installButton=document.createElement('button');
    installButton.type='button';
    installButton.className='pwa-install-btn';
    installButton.textContent='↓ Install';
    installButton.setAttribute('aria-label','CCTV PJL অ্যাপ ইনস্টল করুন');
    installButton.addEventListener('click',async function(){
      if(!deferredInstallPrompt) return;
      var promptEvent=deferredInstallPrompt;
      deferredInstallPrompt=null;
      installButton.disabled=true;
      try{
        await promptEvent.prompt();
        var choice=await promptEvent.userChoice;
        if(choice && choice.outcome==='accepted') installButton.remove();
        else installButton.disabled=false;
      }catch(error){
        installButton.disabled=false;
      }
    });
    actions.appendChild(installButton);
  }

  window.addEventListener('beforeinstallprompt',function(event){
    event.preventDefault();
    deferredInstallPrompt=event;
    addInstallButton();
  });

  window.addEventListener('appinstalled',function(){
    deferredInstallPrompt=null;
    if(installButton) installButton.remove();
    installButton=null;
  });

  window.addEventListener('load',function(){
    navigator.serviceWorker.register('/sw.js',{scope:'/'})
      .catch(function(error){console.warn('PWA service worker registration failed:',error);});
    addInstallButton();
  });
})();
