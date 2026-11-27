(() => {
  const apps = window.__testApps;
  const main = document.querySelector('main');
  const sidebar = document.querySelector('nav');
  const unitKey = id => 'units:' + id;
  let page = 0, mounted = '';
  const unitsFor = id => JSON.parse(localStorage.getItem(unitKey(id)) || '[]');
  function catalog(next = 0) {
    mounted = ''; page = next; sidebar.replaceChildren();
    const app = apps[page];
    main.innerHTML = '<h1>所有应用</h1><div role="grid" aria-label="应用"><div class="particle-table-row" role="row">' +
      '<ess-cell essfield="app_mgmt_app"><span class="primary-label-text">' + app.appName + '</span><span class="secondary-label">Android</span></ess-cell>' +
      '<ess-cell essfield="app_mgmt_external_id"><span>ca-app-' + app.publisherId + '~</span><span>' + app.appId.split('~')[1] + '</span></ess-cell>' +
      '<ess-cell essfield="app_mgmt_store_id">' + app.storeId + '</ess-cell></div></div>' +
      '<div class="wrap-content"><span>第 ' + (page + 1) + ' - ' + (page + 1) + ' 行，共 ' + apps.length + ' 行</span><div class="pager-buttons">' +
      '<button class="first" aria-label="转到首页" aria-disabled="' + (page === 0) + '">首页</button>' +
      '<button class="next" aria-label="转到下一页" aria-disabled="' + (page === apps.length - 1) + '">下一页</button></div></div>';
    // The footer changes before the row data, as in the observed live SPA.
    const turn = target => {
      main.querySelector('.wrap-content span').textContent = '第 ' + (target + 1) + ' - ' + (target + 1) + ' 行，共 ' + apps.length + ' 行';
      setTimeout(() => catalog(target), 35);
    };
    main.querySelector('.first').onclick = () => turn(0);
    main.querySelector('.next').onclick = () => turn(page + 1);
  }
  function route() {
    if (location.pathname === '/v2/apps/list') { catalog(); return; }
    const numeric = location.pathname.match(/^\/v2\/apps\/(\d{10})\//)?.[1];
    const target = apps.find(app => app.appId.endsWith('~' + numeric));
    if (!target) throw new Error('Unknown fixture app route');
    if (mounted !== target.appId) {
      sidebar.innerHTML = '<span class="primary-label unlinked-primary-text">' + target.appName + '</span>' +
        '<material-list-item role="link" href="/v2/apps/' + numeric + '/adunits/list" aria-label="“' + target.appName + '”中的广告单元">广告单元</material-list-item>';
      window.__mountFixture(numeric, unitsFor(target.appId)); mounted = target.appId;
      window.fixture.setExtendedForms(true);
    }
    const fixture = window.fixture;
    fixture.units.splice(0, fixture.units.length, ...unitsFor(target.appId));
    if (location.pathname.endsWith('/settings')) {
      main.innerHTML = '<h1>应用设置</h1><p>' + target.appId + '</p>'; return;
    }
    if (location.pathname.endsWith('/adunits/list')) {
      if (!fixture.units.length) {
        main.innerHTML = '<h1>创建广告单元以展示广告</h1><button>开始</button>';
        main.querySelector('button').onclick = fixture.renderFormats;
      } else fixture.renderList();
      return;
    }
    const id = location.pathname.match(/\/adunits\/(\d{10})\/edit$/)?.[1];
    const unit = fixture.units.find(unit => unit.unitId.endsWith('/' + id));
    if (!unit) throw new Error('Unknown fixture unit');
    fixture.renderDetail(unit);
  }
  addEventListener('popstate', route);
  document.addEventListener('click', event => {
    const button = event.target.closest?.('.btn-yes');
    if (!button || button.getAttribute('aria-disabled') === 'true') return;
    event.preventDefault(); event.stopImmediatePropagation();
    button.setAttribute('aria-disabled', 'true');
    const target = apps.find(app => app.appId === mounted), fixture = window.fixture;
    const values = fixture.readForm();
    window.__fakeCreate({ ...values, appId: target.appId, appName: target.appName, clickedAt: Date.now() }).then(unit => {
      const all = unitsFor(target.appId); all.push(unit); localStorage.setItem(unitKey(target.appId), JSON.stringify(all));
      fixture.units.splice(0, fixture.units.length, ...all);
      history.pushState({}, '', '/v2/apps/' + target.appId.split('~')[1] + '/adunits/' + unit.unitId.split('/')[1] + '/edit');
      fixture.renderDetail(window.__corruptSave ? { ...unit, floor: '999' } : unit);
    }).catch(error => { setTimeout(() => { throw error; }); });
  }, true);
  route();
})();
