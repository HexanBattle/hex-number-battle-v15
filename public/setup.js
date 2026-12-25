// 開局設定彈窗：沿用原本 #size、#special 同 #createBtn，遊戲邏輯冇改
(()=>{
  const $=id=>document.getElementById(id), box=$('setup');
  function chips(){
    for(const id of ['size','special']){
      const sel=$(id), row=$(id+'Chips');
      row.innerHTML='';
      for(const o of sel.options){
        const b=document.createElement('button');
        b.type='button'; b.textContent=o.textContent; b.dataset.value=o.value;
        b.setAttribute('aria-pressed',String(o.value===sel.value));
        b.onclick=()=>{ sel.value=o.value; chips(); };
        row.appendChild(b);
      }
    }
  }
  $('size').value='medium';
  $('goBtn').onclick=()=>{
    const tab=document.querySelector('.mode-tabs .tab.active');
    $('setupTitle').textContent=tab?tab.textContent:'';
    chips(); box.showModal();
  };
  $('setupClose').onclick=()=>box.close();
  $('createBtn').addEventListener('click',()=>box.close());
})();
