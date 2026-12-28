// Warehouse management.
Object.assign(App, {
  // ─── WAREHOUSE MANAGEMENT ─────────────────────────────────────────────────

  async renderWarehouse() {
    this.warehouseTab = this.warehouseTab || 'locations';
    document.getElementById('content').innerHTML = `
      <div class="section-header">
        <h2>Warehouse Management</h2>
        <div id="wh-header-actions"></div>
      </div>
      <div class="crm-tabs" id="wh-tabs-nav">
        <button class="crm-tab" onclick="App.switchWhTab('locations')">Locations</button>
        <button class="crm-tab" onclick="App.switchWhTab('zones')">Zones</button>
        <button class="crm-tab" onclick="App.switchWhTab('bins')">Bins</button>
        <button class="crm-tab" onclick="App.switchWhTab('assignments')">Product Assignments</button>
      </div>
      <div id="wh-tab-content"></div>`;
    document.querySelectorAll('#wh-tabs-nav .crm-tab').forEach((btn,i) => {
      const tabs = ['locations','zones','bins','assignments'];
      btn.classList.toggle('active', tabs[i] === this.warehouseTab);
    });
    await this.renderWhTab();
  },

  switchWhTab(tab) {
    this.warehouseTab = tab;
    document.querySelectorAll('#wh-tabs-nav .crm-tab').forEach((btn,i) => {
      const tabs = ['locations','zones','bins','assignments'];
      btn.classList.toggle('active', tabs[i] === tab);
    });
    this.renderWhTab();
  },

  async renderWhTab() {
    const el = document.getElementById('wh-tab-content');
    const hdr = document.getElementById('wh-header-actions');
    if (!el) return;
    if (this.warehouseTab === 'locations') {
      if (hdr) hdr.innerHTML = '';
      await this.renderWhLocations(el);
    } else if (this.warehouseTab === 'zones') {
      if (hdr) hdr.innerHTML = '<button class="btn btn-primary btn-sm" onclick="App.showZoneModal()">+ New Zone</button>';
      await this.renderWhZones(el);
    } else if (this.warehouseTab === 'bins') {
      if (hdr) hdr.innerHTML = '<button class="btn btn-primary btn-sm" onclick="App.showBinModal()">+ New Bin</button>';
      await this.renderWhBins(el);
    } else if (this.warehouseTab === 'assignments') {
      if (hdr) hdr.innerHTML = '<button class="btn btn-primary btn-sm" onclick="App.showAssignmentModal()">+ Assign Product</button>';
      await this.renderWhAssignments(el);
    }
  },

  async renderWhLocations(el) {
    const branches = await this.api('GET', '/branches');
    const whCount = branches.filter(b => b.is_warehouse).length;
    el.innerHTML = `
      <p style="color:var(--text-muted);font-size:13px;margin-bottom:12px">Any active location — store or warehouse — can have zones (e.g. aisles) and bins (e.g. shelves) set up in the Zones and Bins tabs. Marking a branch as a "Warehouse" below only affects sales reporting (it's excluded from Dashboard/Reports sales figures), not bin management.</p>
      <p style="color:var(--text-muted);font-size:13px;margin-bottom:12px">A <strong>Rental Yard</strong> holds rental equipment and issues, receives, dispatches and services it, but never sells: nothing is rung up there, and a rental of its equipment is credited to and paid at the salesperson's own location.</p>
      ${whCount > 0
        ? `<div style="margin-bottom:12px;padding:8px 14px;background:rgba(59,130,246,0.08);border-left:3px solid #3b82f6;border-radius:4px;font-size:13px;color:#3b82f6">
            🏭 ${whCount} warehouse location${whCount>1?'s':''} excluded from sales reporting.
           </div>`
        : ''}
      <table class="table">
        <thead><tr><th>Code</th><th>Name</th><th>City / State</th><th>Manager</th><th>Type</th><th></th></tr></thead>
        <tbody>${branches.map(b => `
          <tr style="${b.is_warehouse?'background:rgba(59,130,246,0.05);border-left:3px solid #3b82f6':''}">
            <td><span class="badge badge-secondary">${b.branch_code}</span></td>
            <td><strong>${b.name}</strong>${b.is_warehouse?' <span title="Warehouse branch" style="margin-left:4px">🏭</span>':''}</td>
            <td style="color:var(--text-muted)">${[b.city,b.state].filter(Boolean).join(', ')||'—'}</td>
            <td>${b.manager||'—'}</td>
            <td><span class="badge ${b.is_warehouse||b.is_rental_yard?'badge-info':'badge-secondary'}">${b.is_warehouse?'✓ Warehouse':b.is_rental_yard?'✓ Rental Yard':'Retail'}</span></td>
            <td style="text-align:right;white-space:nowrap">
              ${b.is_rental_yard ? '' : `<button class="btn btn-sm ${b.is_warehouse?'btn-danger':'btn-primary'}" onclick="App.toggleWarehouse(${b.id},${b.is_warehouse?0:1})">
                ${b.is_warehouse?'Remove Warehouse':'Mark as Warehouse'}
              </button>`}
              ${b.is_warehouse ? '' : `<button class="btn btn-sm ${b.is_rental_yard?'btn-danger':'btn-outline'}" onclick="App.toggleRentalYard(${b.id},${b.is_rental_yard?0:1})">
                ${b.is_rental_yard?'Remove Rental Yard':'Mark as Rental Yard'}
              </button>`}
            </td>
          </tr>`).join('')}
        </tbody>
      </table>`;
  },

  async toggleWarehouse(id, val) {
    const branch = await this.api('GET', `/branches/${id}`);
    try {
      await this.api('PUT', `/branches/${id}`, { ...branch, is_warehouse: val });
      this.alert(val ? `"${branch.name}" marked as warehouse` : `Warehouse flag removed from "${branch.name}"`);
      this.renderWhTab();
    } catch(e) { this.alert(e.message, 'error'); }
  },

  // Branches.is_rental_yard: see the note above the Locations table.
  async toggleRentalYard(id, val) {
    const branch = await this.api('GET', `/branches/${id}`);
    if (val && !confirm(`Mark "${branch.name}" as the rental yard? Nothing can be sold or paid for there; rentals of its equipment are credited to and paid at the salesperson's own location.`)) return;
    try {
      await this.api('PUT', `/branches/${id}`, { ...branch, is_rental_yard: val });
      this.alert(val ? `"${branch.name}" marked as rental yard` : `Rental yard mark removed from "${branch.name}"`);
      this.renderWhTab();
    } catch(e) { this.alert(e.message, 'error'); }
  },

  async renderWhZones(el) {
    const [zones, branches] = await Promise.all([
      this.api('GET', '/warehouse/zones'),
      this.api('GET', '/branches'),
    ]);
    this._whBranches = branches;
    const activeBranches = branches.filter(b => b.active);
    el.innerHTML = `
      ${activeBranches.length === 0 ? `<div style="margin-bottom:12px;padding:8px 14px;background:rgba(245,158,11,0.08);border-left:3px solid #d97706;border-radius:4px;font-size:13px;color:#d97706">
        No active locations configured. Go to the <strong>Locations</strong> tab to add one first.
      </div>` : ''}
      <div style="margin-bottom:12px;display:flex;gap:8px;align-items:center">
        <label style="font-size:13px;color:var(--text-muted)">Filter by location:</label>
        <select id="zone-filter-branch" onchange="App.filterZones()" style="width:200px">
          <option value="">All Locations</option>
          ${activeBranches.map(b=>`<option value="${b.id}">${b.name}${b.is_warehouse?' 🏭':''}</option>`).join('')}
        </select>
      </div>
      <table class="table">
        <thead><tr><th>Code</th><th>Zone Name</th><th>Location</th><th>Bins</th><th>Description</th><th></th></tr></thead>
        <tbody id="zones-tbody">${this._renderZoneRows(zones)}</tbody>
      </table>
      ${zones.length===0?'<div class="empty-state"><p>No zones yet. Create zones to organise storage areas (e.g. aisles) within a location.</p></div>':''}`;
  },

  _renderZoneRows(zones) {
    if (!zones.length) return '<tr><td colspan="6" style="text-align:center;color:var(--text-muted)">No zones found</td></tr>';
    return zones.map(z => `
      <tr>
        <td>${z.code?`<span class="badge badge-secondary">${z.code}</span>`:'—'}</td>
        <td><strong>${z.name}</strong></td>
        <td>${z.branch_name||'—'}</td>
        <td><span class="badge badge-info">${z.bin_count} bins</span></td>
        <td style="color:var(--text-muted)">${z.description||'—'}</td>
        <td style="text-align:right;white-space:nowrap">
          <button class="btn btn-sm btn-outline" onclick='App.showZoneModal(${JSON.stringify(z)})'>Edit</button>
          <button class="btn btn-sm btn-danger" onclick="App.deleteZone(${z.id})">Delete</button>
        </td>
      </tr>`).join('');
  },

  async filterZones() {
    const branchId = document.getElementById('zone-filter-branch')?.value;
    const zones = await this.api('GET', `/warehouse/zones${branchId?'?branch_id='+branchId:''}`);
    const tbody = document.getElementById('zones-tbody');
    if (tbody) tbody.innerHTML = this._renderZoneRows(zones);
  },

  showZoneModal(zone) {
    const branches = (this._whBranches || []).filter(b => b.active);
    this.showModal(`
      <div class="modal" style="max-width:460px">
        <div class="modal-header">
          <span class="modal-title">${zone?'Edit Zone':'New Zone'}</span>
          <button class="modal-close">✕</button>
        </div>
        <div class="modal-body">
          ${branches.length===0?'<div style="padding:8px 12px;background:rgba(245,158,11,0.1);border-radius:4px;color:#d97706;font-size:13px;margin-bottom:12px">No active locations found. Add a branch first.</div>':''}
          <div class="input-row">
            <div class="form-group"><label>Location *</label>
              <select id="z-branch">
                <option value="">Select location…</option>
                ${branches.map(b=>`<option value="${b.id}" ${zone&&zone.branch_id==b.id?'selected':''}>${b.name}${b.is_warehouse?' 🏭':''}</option>`).join('')}
              </select>
            </div>
            <div class="form-group"><label>Zone Code</label>
              <input id="z-code" placeholder="e.g. A" value="${zone&&zone.code?zone.code:''}">
            </div>
          </div>
          <div class="form-group"><label>Zone Name *</label>
            <input id="z-name" placeholder="e.g. Aisle 3, Receiving Area" value="${zone?zone.name:''}">
          </div>
          <div class="form-group"><label>Description</label>
            <input id="z-desc" placeholder="Optional" value="${zone&&zone.description?zone.description:''}">
          </div>
        </div>
        <div class="modal-footer">
          <button class="btn btn-secondary" onclick="App.closeModal()">Cancel</button>
          <button class="btn btn-primary" onclick="App.saveZone(${zone?zone.id:'null'})">Save Zone</button>
        </div>
      </div>`);
  },

  async saveZone(id) {
    const data = {
      branch_id:   document.getElementById('z-branch').value,
      code:        document.getElementById('z-code').value.trim()||null,
      name:        document.getElementById('z-name').value.trim(),
      description: document.getElementById('z-desc').value.trim()||null,
    };
    if (!data.branch_id||!data.name) return this.alert('Location and name required','error');
    try {
      if (id) await this.api('PUT',`/warehouse/zones/${id}`,data);
      else    await this.api('POST','/warehouse/zones',data);
      this.alert(id?'Zone updated':'Zone created');
      this.closeModal();
      this.renderWhTab();
    } catch(e) { this.alert(e.message,'error'); }
  },

  async deleteZone(id) {
    if (!confirm('Delete this zone? All bins must be removed first.')) return;
    try {
      await this.api('DELETE',`/warehouse/zones/${id}`);
      this.alert('Zone deleted');
      this.renderWhTab();
    } catch(e) { this.alert(e.message,'error'); }
  },

  async renderWhBins(el) {
    const [bins, zones, branches] = await Promise.all([
      this.api('GET','/warehouse/bins'),
      this.api('GET','/warehouse/zones'),
      this.api('GET','/branches'),
    ]);
    this._whZones = zones;
    this._whBranches = branches;
    this._whAllBins = bins;
    const activeBranches = branches.filter(b => b.active);
    el.innerHTML = `
      ${activeBranches.length === 0 ? `<div style="margin-bottom:12px;padding:8px 14px;background:rgba(245,158,11,0.08);border-left:3px solid #d97706;border-radius:4px;font-size:13px;color:#d97706">
        No active locations configured. Go to the <strong>Locations</strong> tab to add one first.
      </div>` : ''}
      <div style="margin-bottom:12px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <label style="font-size:13px;color:var(--text-muted)">Filter:</label>
        <select id="bin-filter-branch" onchange="App._whBinFilterOptions();App.filterBins()" style="width:175px">
          <option value="">All Locations</option>
          ${activeBranches.map(b=>`<option value="${b.id}">${b.name}${b.is_warehouse?' 🏭':''}</option>`).join('')}
        </select>
        <select id="bin-filter-zone" onchange="App._whBinFilterOptions();App.filterBins()" style="width:175px"></select>
        <select id="bin-filter-shelf" onchange="App._whBinFilterOptions();App.filterBins()" style="width:140px"></select>
        <select id="bin-filter-bin" onchange="App.filterBins()" style="width:175px"></select>
        <span style="margin-left:auto;display:flex;gap:6px">
          <button class="btn btn-sm" id="bin-view-bins" onclick="App._whSetBinView('bins')">Bins</button>
          <button class="btn btn-sm" id="bin-view-items" onclick="App._whSetBinView('items')">Items / Move</button>
          <button class="btn btn-sm" id="bin-view-moves" onclick="App._whSetBinView('moves')">Bin History</button>
        </span>
      </div>
      <div id="bin-items-view" style="display:none">
        <div style="margin-bottom:10px;display:flex;gap:10px;align-items:center;flex-wrap:wrap">
          <input id="bin-item-search" placeholder="Search item or SKU…" oninput="App._whSearchBinItems()" style="width:240px">
          <span id="bin-items-selected" style="font-size:13px;color:var(--text-muted)"></span>
          <button class="btn btn-primary btn-sm" id="bin-items-move" style="margin-left:auto" onclick="App.showMoveBinItems()">Move Selected</button>
        </div>
        <table class="table">
          <thead><tr>
            <th style="width:110px"><label style="display:flex;gap:6px;align-items:center;cursor:pointer;margin:0;white-space:nowrap"><input type="checkbox" id="bin-items-all" onchange="App._whSelectAllBinItems(this.checked)"> Select all</label></th>
            <th>Item</th><th>SKU</th><th>Bin</th><th>Zone / Bay</th><th>Shelf</th><th>Location</th><th>Qty in Bin</th><th>Qty to Move</th>
          </tr></thead>
          <tbody id="bin-items-tbody"></tbody>
        </table>
      </div>
      <div id="bin-moves-view" style="display:none">
        <div style="margin-bottom:10px;display:flex;gap:10px;align-items:center;flex-wrap:wrap">
          <input id="bin-moves-q" placeholder="Search item or SKU…" oninput="clearTimeout(App._whMovesTimer);App._whMovesTimer=setTimeout(()=>App.filterBins(),300)" style="width:220px">
          <select id="bin-moves-action" onchange="App.filterBins()" style="width:165px">
            <option value="">All Changes</option><option value="move">Moved</option><option value="quantity">Quantity changed</option><option value="assign">Assigned</option><option value="remove">Removed</option><option value="relocate">Bin moved</option>
          </select>
          <select id="bin-moves-who" onchange="App.filterBins()" style="width:175px"><option value="">Everyone</option></select>
          <label style="font-size:13px;color:var(--text-muted)">From</label><input type="date" id="bin-moves-start" onchange="App.filterBins()" style="width:150px">
          <label style="font-size:13px;color:var(--text-muted)">To</label><input type="date" id="bin-moves-end" onchange="App.filterBins()" style="width:150px">
          <span id="bin-moves-count" style="font-size:13px;color:var(--text-muted)"></span>
        </div>
        <table class="table">
          <thead><tr><th>Date</th><th>By</th><th>Change</th><th>Item</th><th>SKU</th><th>From Bin</th><th>To Bin</th><th>Qty</th><th>Left in Bin</th><th>Location</th></tr></thead>
          <tbody id="bin-moves-tbody"></tbody>
        </table>
      </div>
      <div id="bins-table">
      <div style="margin-bottom:10px;display:flex;gap:10px;align-items:center">
        <span id="bins-selected" style="font-size:13px;color:var(--text-muted)"></span>
        <button class="btn btn-primary btn-sm" id="bins-move" style="margin-left:auto" onclick="App.showMoveBins(App._whTickedBins())">Move Selected Bins</button>
      </div>
      <table class="table">
        <thead><tr><th style="width:110px"><label style="display:flex;gap:6px;align-items:center;cursor:pointer;margin:0;white-space:nowrap"><input type="checkbox" id="bins-all" onchange="App._whSelectAllBins(this.checked)"> Select all</label></th><th>Bin Code</th><th>Zone / Bay</th><th>Shelf</th><th>Location</th><th>Items in Bin</th><th>Capacity</th><th>Status</th><th></th></tr></thead>
        <tbody id="bins-tbody">${this._renderBinRows(bins)}</tbody>
      </table>
      </div>
      ${bins.length===0?'<div class="empty-state"><p>No bins yet. Add zones first, then create bins within them.</p></div>':''}`;
    this._whBinItems = [];
    this._whBinFilterOptions();
    this._whSetBinView('bins', false);
    this._whBinsChanged();
  },

  // Each box on the Bins tab offers only what's inside the boxes before it:
  // location → zone / bay → shelf → bin.
  _whBinFilterOptions() {
    const box = k => document.getElementById(`bin-filter-${k}`);
    if (!box('bin')) return;
    const esc = v => this.escapeAttr(v);
    const fill = (sel, first, opts) => {
      const cur = sel.value;
      sel.innerHTML = `<option value="">${first}</option>${opts.map(([v, t]) => `<option value="${v}">${esc(t)}</option>`).join('')}`;
      sel.value = opts.some(([v]) => String(v) === cur) ? cur : '';
    };
    const branchId = box('branch').value;
    fill(box('zone'), 'All Zones / Bays', (this._whZones || []).filter(z => !branchId || String(z.branch_id) === branchId)
      .map(z => [z.id, `${z.name} (${z.branch_name})`]));
    const zoneId = box('zone').value;
    const atBranch = (this._whAllBins || []).filter(b => !branchId || String(b.location_id) === branchId);
    box('shelf').innerHTML = this._whShelfOptionsHtml(atBranch, zoneId, box('shelf').value);
    const shelf = box('shelf').value;
    fill(box('bin'), 'All Bins', atBranch.filter(b => (!zoneId || String(b.zone_id) === zoneId) && (!shelf || b.shelf === shelf))
      .map(b => [b.id, b.bin_code]));
  },

  _whSetBinView(view, reload = true) {
    this._whBinView = view;
    for (const [v, el] of [['bins', 'bins-table'], ['items', 'bin-items-view'], ['moves', 'bin-moves-view']]) {
      document.getElementById(el).style.display = v === view ? '' : 'none';
      document.getElementById(`bin-view-${v}`).className = `btn btn-sm ${v === view ? 'btn-primary' : 'btn-outline'}`;
    }
    if (reload) return this.filterBins();
  },

  // "Move Items" on a bin's row: the Items / Move view for just that bin.
  _whMoveFromBin(binId) {
    document.getElementById('bin-filter-bin').value = String(binId);
    document.getElementById('bin-item-search').value = '';
    return this._whSetBinView('items');
  },

  _renderBinItemRows(rows) {
    if (!rows.length) return '<tr><td colspan="9" style="text-align:center;color:var(--text-muted)">No items in these bins</td></tr>';
    const esc = v => this.escapeAttr(v ?? '');
    return rows.map(a => `
      <tr data-asn="${a.id}">
        <td><input type="checkbox" class="bin-item-cb" aria-label="Select ${esc(a.product_name)}" onchange="App._whBinItemsChanged()"></td>
        <td><strong>${esc(a.product_name)}</strong>${a.is_primary ? ' <span class="badge badge-success">Primary</span>' : ''}</td>
        <td>${esc(a.sku)}</td>
        <td><strong>${esc(a.bin_code)}</strong></td>
        <td>${esc(a.zone_name || '—')}</td>
        <td>${esc(a.shelf || '—')}</td>
        <td>${esc(a.location_name || '—')}</td>
        <td>${a.quantity}</td>
        <td><input type="number" class="bin-item-qty" min="0" max="${a.quantity}" step="any" value="${a.quantity}" ${Number(a.quantity) > 0 ? '' : 'disabled'} style="width:80px;padding:4px 6px"></td>
      </tr>`).join('');
  },

  // Actions as stored by binLogStmt (routes/warehouse.js). A quantity typed
  // over has the same bin on both sides, so it's shown once, as old → new.
  _renderBinMoves({ moves, total, people }) {
    const label = { move: 'Moved', quantity: 'Quantity changed', assign: 'Assigned', remove: 'Removed', relocate: 'Bin moved' };
    const place = (code, at) => `${esc(code)}<div style="font-size:11px;font-weight:400;color:var(--text-muted)">${esc(at || 'No bay')}</div>`;
    const esc = v => this.escapeAttr(v ?? '');
    const who = document.getElementById('bin-moves-who');
    const cur = who.value;
    who.innerHTML = `<option value="">Everyone</option>${people.map(p => `<option value="${p.id}">${esc(p.name || `#${p.id}`)}</option>`).join('')}`;
    who.value = people.some(p => String(p.id) === cur) ? cur : '';
    document.getElementById('bin-moves-count').textContent = total > moves.length ? `Latest ${moves.length} of ${total} changes` : `${total} change${total === 1 ? '' : 's'}`;
    document.getElementById('bin-moves-tbody').innerHTML = moves.length ? moves.map(m => `
      <tr>
        <td style="white-space:nowrap">${this.fmtDateTime(m.created_at)}</td>
        <td>${esc(m.employee_name || '—')}</td>
        <td>${label[m.action] || esc(m.action)}</td>
        <td>${m.action === 'relocate' ? `<span style="font-size:12px">${esc(m.product_name || 'Empty bin')}</span>` : `<strong>${esc(m.product_name)}</strong>`}</td>
        <td>${esc(m.sku)}</td>
        <td>${m.action === 'relocate' ? place(m.from_bin_code, m.from_place) : esc(m.from_bin_code || '—')}</td>
        <td><strong>${m.action === 'quantity' ? '—' : m.action === 'relocate' ? place(m.to_bin_code, m.to_place) : esc(m.to_bin_code || '—')}</strong></td>
        <td style="white-space:nowrap">${m.action === 'quantity' ? `${Math.round((m.left_in_bin - m.quantity) * 1e4) / 1e4} → ${m.left_in_bin}` : m.quantity}</td>
        <td>${m.action === 'assign' ? '—' : m.left_in_bin}</td>
        <td>${esc(m.location_name || '—')}</td>
      </tr>`).join('') : '<tr><td colspan="10" style="text-align:center;color:var(--text-muted)">No changes found</td></tr>';
  },

  // Hides rows rather than redrawing, so ticks and quantities survive a search.
  _whSearchBinItems() {
    const words = (document.getElementById('bin-item-search')?.value || '').toLowerCase().split(/\s+/).filter(Boolean);
    const byId = new Map((this._whBinItems || []).map(a => [String(a.id), a]));
    document.querySelectorAll('#bin-items-tbody tr[data-asn]').forEach(tr => {
      const a = byId.get(tr.dataset.asn);
      const text = `${a?.product_name || ''} ${a?.sku || ''}`.toLowerCase();
      tr.style.display = words.every(w => text.includes(w)) ? '' : 'none';
    });
    this._whBinItemsChanged();
  },

  _whSelectAllBinItems(on) {
    document.querySelectorAll('#bin-items-tbody tr[data-asn]').forEach(tr => {
      if (tr.style.display !== 'none') tr.querySelector('.bin-item-cb').checked = on;
    });
    this._whBinItemsChanged();
  },

  _whBinItemsChanged() {
    const trs = [...document.querySelectorAll('#bin-items-tbody tr[data-asn]')];
    const ticked = tr => tr.querySelector('.bin-item-cb').checked;
    const shown = trs.filter(tr => tr.style.display !== 'none');
    const n = trs.filter(ticked).length;
    const shownTicked = shown.filter(ticked).length;
    const all = document.getElementById('bin-items-all');
    all.checked = shown.length > 0 && shownTicked === shown.length;
    all.indeterminate = shownTicked > 0 && shownTicked < shown.length;
    document.getElementById('bin-items-selected').textContent = `${n} of ${trs.length} selected`;
    document.getElementById('bin-items-move').disabled = !n;
  },

  showMoveBinItems() {
    const byId = new Map((this._whBinItems || []).map(a => [String(a.id), a]));
    const picked = [];
    for (const tr of document.querySelectorAll('#bin-items-tbody tr[data-asn]')) {
      if (!tr.querySelector('.bin-item-cb').checked) continue;
      const a = byId.get(tr.dataset.asn);
      const have = Number(a.quantity) || 0;
      const qty = have > 0 ? Number(tr.querySelector('.bin-item-qty').value) : have;
      if (have > 0 && !(qty > 0 && qty <= have)) return this.alert(`${a.product_name}: enter a quantity to move from 1 to ${have}`, 'error');
      picked.push({ a, qty, whole: qty === have });
    }
    if (!picked.length) return this.alert('Select the items to move', 'error');
    const locations = [...new Set(picked.map(p => p.a.location_id).filter(Boolean).map(String))];
    if (locations.length > 1) return this.alert('These items are at different locations — filter to one location first. Stock moves between locations with a branch transfer.', 'error');
    const from = [...new Set(picked.map(p => String(p.a.bin_id)))];
    this._whMove = {
      picked,
      bins: (this._whAllBins || []).filter(b => b.active && (!locations.length || String(b.location_id) === locations[0])
        && !(from.length === 1 && String(b.id) === from[0])),
    };
    const esc = v => this.escapeAttr(v ?? '');
    this.showModal(`
      <div class="modal" style="max-width:560px">
        <div class="modal-header">
          <span class="modal-title">Move ${picked.length} Item${picked.length === 1 ? '' : 's'} to Another Bin</span>
          <button class="modal-close">✕</button>
        </div>
        <div class="modal-body">
          <div style="max-height:200px;overflow-y:auto;margin-bottom:14px">
            <table class="table" style="font-size:13px">
              <thead><tr><th>Item</th><th>From Bin</th><th>Qty</th></tr></thead>
              <tbody>${picked.map(p => `<tr><td>${esc(p.a.product_name)}</td><td>${esc(p.a.bin_code)}</td><td>${p.qty}</td></tr>`).join('')}</tbody>
            </table>
          </div>
          <div class="form-group"><label>Move to Bin *${picked[0].a.location_name ? ` (${esc(picked[0].a.location_name)})` : ''}</label>
            <input id="mv-bin-search" placeholder="Search bin, bay or shelf…" autocomplete="off" oninput="App._whMoveBinOptions()" style="margin-bottom:6px">
            <select id="mv-bin" size="7" style="height:auto" onchange="App._whMoveCapacity()"></select>
          </div>
          <div id="mv-capacity" style="font-size:13px;color:#b45309"></div>
        </div>
        <div class="modal-footer">
          <button class="btn btn-secondary" onclick="App.closeModal()">Cancel</button>
          <button class="btn btn-primary" id="mv-save" onclick="App.moveBinItems()">Move</button>
        </div>
      </div>`);
    this._whMoveBinOptions();
  },

  _whMoveBinOptions() {
    const sel = document.getElementById('mv-bin');
    const words = document.getElementById('mv-bin-search').value.toLowerCase().split(/\s+/).filter(Boolean);
    const cur = sel.value;
    const label = b => [b.bin_code, b.zone_name, b.shelf ? `Shelf ${b.shelf}` : null].filter(Boolean).join(' — ');
    const bins = this._whMove.bins.filter(b => words.every(w => label(b).toLowerCase().includes(w)));
    sel.innerHTML = bins.length ? bins.map(b => `<option value="${b.id}">${this.escapeAttr(label(b))}</option>`).join('')
      : '<option value="" disabled>No other active bins found at this location</option>';
    sel.value = bins.some(b => String(b.id) === cur) ? cur : '';
    this._whMoveCapacity();
  },

  // A bin's capacity is a guide, so going over it warns but doesn't stop.
  _whMoveCapacity() {
    const bin = this._whMove.bins.find(b => String(b.id) === document.getElementById('mv-bin').value);
    let msg = '';
    if (bin?.capacity) {
      const total = (Number(bin.total_qty) || 0) + this._whMove.picked.reduce((t, p) => t + (String(p.a.bin_id) === String(bin.id) ? 0 : p.qty), 0);
      if (total > bin.capacity) msg = `Bin ${bin.bin_code} would hold ${total}, over its capacity of ${bin.capacity}.`;
    }
    document.getElementById('mv-capacity').textContent = msg;
  },

  async moveBinItems() {
    const binId = document.getElementById('mv-bin').value;
    if (!binId) return this.alert('Choose the bin to move to', 'error');
    const btn = document.getElementById('mv-save');
    btn.disabled = true;
    try {
      const r = await this.api('POST', '/warehouse/assignments/move', {
        bin_id: Number(binId),
        items: this._whMove.picked.map(p => (p.whole ? { id: p.a.id } : { id: p.a.id, quantity: p.qty })),
      });
      this.closeModal();
      this.alert(`${r.moved} item${r.moved === 1 ? '' : 's'} moved to bin ${r.bin_code}${r.skipped ? ` (${r.skipped} already there)` : ''}`);
      this._whAllBins = await this.api('GET', '/warehouse/bins');
      await this.filterBins();
    } catch (e) { btn.disabled = false; this.alert(e.message, 'error'); }
  },

  _whTickedBins() {
    return [...document.querySelectorAll('#bins-tbody .bin-cb:checked')].map(c => Number(c.value));
  },

  _whSelectAllBins(on) {
    document.querySelectorAll('#bins-tbody .bin-cb').forEach(c => { c.checked = on; });
    this._whBinsChanged();
  },

  _whBinsChanged() {
    const total = document.querySelectorAll('#bins-tbody .bin-cb').length;
    const n = this._whTickedBins().length;
    const all = document.getElementById('bins-all');
    all.checked = total > 0 && n === total;
    all.indeterminate = n > 0 && n < total;
    document.getElementById('bins-selected').textContent = `${n} of ${total} selected`;
    document.getElementById('bins-move').disabled = !n;
  },

  // Move Bin / Move Selected Bins: the bins themselves, with their items, to
  // another bay at the same location, picked from its bays or typed as new.
  showMoveBins(ids) {
    const bins = ids.map(id => (this._whAllBins || []).find(b => b.id === id)).filter(Boolean);
    if (!bins.length) return this.alert('Select the bins to move', 'error');
    const homeless = bins.find(b => !b.location_id);
    if (homeless) return this.alert(`Bin ${homeless.bin_code} has no location — set it with Edit first`, 'error');
    const locationId = String(bins[0].location_id);
    if (bins.some(b => String(b.location_id) !== locationId)) return this.alert('These bins are at different locations — filter to one location first', 'error');
    const esc = v => this.escapeAttr(v ?? '');
    const zones = (this._whZones || []).filter(z => String(z.branch_id) === locationId)
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    const location = (this._whBranches || []).find(x => String(x.id) === locationId)?.name;
    const one = bins.length === 1;
    this._whBinMove = { bins, zones };
    this.showModal(`
      <div class="modal" style="max-width:560px">
        <div class="modal-header">
          <span class="modal-title">${one ? `Move Bin ${esc(bins[0].bin_code)}` : `Move ${bins.length} Bins`}</span>
          <button class="modal-close">✕</button>
        </div>
        <div class="modal-body">
          <div style="max-height:220px;overflow-y:auto;margin-bottom:14px">
            <table class="table" style="font-size:13px">
              <thead><tr><th>Bin</th><th>Now in</th><th>Items moving with it</th></tr></thead>
              <tbody>${bins.map(b => `<tr><td><strong>${esc(b.bin_code)}</strong></td>
                <td>${esc([b.zone_name, b.shelf && (/^shelf/i.test(b.shelf) ? b.shelf : `Shelf ${b.shelf}`)].filter(Boolean).join(', ') || 'No bay')}</td>
                <td>${b.items ? esc(b.items) : 'Empty'}</td></tr>`).join('')}</tbody>
            </table>
          </div>
          <div class="input-row">
            <div class="form-group"><label>Move to Zone / Bay *${location ? ` (${esc(location)})` : ''}</label>
              <select id="mb-zone" onchange="App._whMoveBinBay()">
                <option value="">Choose a bay…</option>
                <option value="new">+ New bay…</option>
                ${zones.map(z => `<option value="${z.id}">${esc(z.name)}</option>`).join('')}
              </select>
              <input id="mb-zone-new" placeholder="New bay name, e.g. Bay 8" autocomplete="off" oninput="App._whMoveBinBay()" style="display:none;margin-top:6px">
            </div>
            <div class="form-group"><label>Shelf</label>
              <input id="mb-shelf" list="mb-shelves" placeholder="${one ? 'Blank = same shelf' : 'Blank = keep each shelf'}" autocomplete="off">
              <datalist id="mb-shelves"></datalist>
            </div>
          </div>
          <div id="mb-hint" style="font-size:13px;color:#b45309"></div>
        </div>
        <div class="modal-footer">
          <button class="btn btn-secondary" onclick="App.closeModal()">Cancel</button>
          <button class="btn btn-primary" id="mb-save" onclick="App.moveBins()">${one ? 'Move Bin' : `Move ${bins.length} Bins`}</button>
        </div>
      </div>`);
  },

  // The bay chosen: { name, zone }, zone being the existing one (also when its
  // name was typed as a new bay).
  _whMoveBinTarget() {
    const v = document.getElementById('mb-zone').value;
    const typed = document.getElementById('mb-zone-new').value.trim();
    const zone = this._whBinMove.zones.find(z => (v === 'new' ? z.name.trim().toLowerCase() === typed.toLowerCase() : String(z.id) === v));
    return { zone, name: zone ? zone.name : v === 'new' ? typed : '' };
  },

  _whMoveBinBay() {
    const isNew = document.getElementById('mb-zone').value === 'new';
    const input = document.getElementById('mb-zone-new');
    if (isNew && input.style.display === 'none') { input.style.display = ''; input.focus(); }
    if (!isNew) input.style.display = 'none';
    const { zone, name } = this._whMoveBinTarget();
    const shelves = [...new Set((this._whAllBins || []).filter(b => zone && b.zone_id === zone.id && b.shelf).map(b => b.shelf))]
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    document.getElementById('mb-shelves').innerHTML = shelves.map(v => `<option value="${this.escapeAttr(v)}"></option>`).join('');
    document.getElementById('mb-hint').textContent = !isNew || !name ? '' : zone ? `${zone.name} already exists — it will be used.` : `${name} will be created.`;
  },

  async moveBins() {
    const { name } = this._whMoveBinTarget();
    if (!name) return this.alert('Choose the bay to move to, or type a new one', 'error');
    const { bins } = this._whBinMove;
    const btn = document.getElementById('mb-save');
    btn.disabled = true;
    try {
      const r = await this.api('POST', '/warehouse/bins/move', { bin_ids: bins.map(b => b.id), zone: name, shelf: document.getElementById('mb-shelf').value.trim() });
      this.closeModal();
      this.alert(`${bins.length === 1 ? `Bin ${bins[0].bin_code}` : `${r.moved} bin${r.moved === 1 ? '' : 's'}`} moved to ${r.zone_name}${r.shelf ? `, ${/^shelf/i.test(r.shelf) ? r.shelf : `Shelf ${r.shelf}`}` : ''}${r.skipped ? ` (${r.skipped} already there)` : ''}`);
      [this._whAllBins, this._whZones] = await Promise.all([this.api('GET', '/warehouse/bins'), this.api('GET', '/warehouse/zones')]);
      this._whBinFilterOptions();
      await this.filterBins();
    } catch (e) { btn.disabled = false; this.alert(e.message, 'error'); }
  },

  _renderBinRows(bins) {
    if (!bins.length) return '<tr><td colspan="9" style="text-align:center;color:var(--text-muted)">No bins found</td></tr>';
    const esc = v => this.escapeAttr(v ?? '');
    return bins.map(b=>`
      <tr>
        <td><input type="checkbox" class="bin-cb" value="${b.id}" aria-label="Select bin ${esc(b.bin_code)}" onchange="App._whBinsChanged()"></td>
        <td><strong>${esc(b.bin_code)}</strong>${b.description ? `<div style="font-size:11px;color:var(--text-muted)">${esc(b.description)}</div>` : ''}</td>
        <td>${esc(b.zone_name||'—')}</td>
        <td>${esc(b.shelf||'—')}</td>
        <td>${esc(b.branch_name||'—')}</td>
        <td style="font-size:12px;max-width:320px">${b.items ? esc(b.items) : '<span style="color:var(--text-muted)">Empty</span>'}</td>
        <td>${b.capacity||'—'}</td>
        <td><span class="badge ${b.active?'badge-success':'badge-secondary'}">${b.active?'Active':'Inactive'}</span></td>
        <td style="text-align:right;white-space:nowrap">
          ${b.assignment_count ? `<button class="btn btn-sm btn-outline" onclick="App._whMoveFromBin(${b.id})">Move Items</button>` : ''}
          <button class="btn btn-sm btn-outline" onclick="App.showMoveBins([${b.id}])">Move Bin</button>
          <button class="btn btn-sm btn-outline" onclick="App.showBinModal(App._whAllBins.find(b=>b.id===${b.id}))">Edit</button>
          <button class="btn btn-sm btn-danger" onclick="App.deleteBin(${b.id})">Delete</button>
        </td>
      </tr>`).join('');
  },

  async filterBins() {
    const branchId = document.getElementById('bin-filter-branch')?.value;
    const zoneId   = document.getElementById('bin-filter-zone')?.value;
    const shelf    = document.getElementById('bin-filter-shelf')?.value;
    const binId    = document.getElementById('bin-filter-bin')?.value;
    const view     = this._whBinView;
    const items    = view === 'items', moves = view === 'moves';
    const q = new URLSearchParams();
    if (branchId) q.set(view === 'bins' ? 'branch_id' : 'location_id', branchId);
    if (zoneId)   q.set('zone_id', zoneId);
    if (shelf)    q.set('shelf', shelf);
    if (binId && view !== 'bins') q.set('bin_id', binId);
    if (moves) for (const [k, id] of [['q', 'bin-moves-q'], ['employee_id', 'bin-moves-who'], ['action', 'bin-moves-action'], ['start', 'bin-moves-start'], ['end', 'bin-moves-end']]) {
      const v = document.getElementById(id)?.value.trim();
      if (v) q.set(k, v);
    }
    // Only the latest choice may draw: an earlier, slower answer is dropped.
    const turn = this._whFilterTurn = (this._whFilterTurn || 0) + 1;
    try {
      const rows = await this.api('GET', `/warehouse/${{ items: 'assignments', moves: 'bin-moves' }[view] || 'bins'}?${q}`);
      const tbody = document.getElementById({ items: 'bin-items-tbody', moves: 'bin-moves-tbody' }[view] || 'bins-tbody');
      if (!tbody || turn !== this._whFilterTurn) return;
      if (moves) {
        this._renderBinMoves(rows);
      } else if (items) {
        this._whBinItems = rows;
        tbody.innerHTML = this._renderBinItemRows(rows);
        this._whSearchBinItems();
      } else {
        tbody.innerHTML = this._renderBinRows(binId ? rows.filter(b => String(b.id) === binId) : rows);
        this._whBinsChanged();
      }
    } catch (e) { this.alert(e.message, 'error'); }
  },

  // Shelf filter (Bins and Product Assignments tabs): the shelves in the
  // chosen bay, or every shelf when no bay is chosen.
  _whShelfOptionsHtml(bins, zoneId = '', current = '') {
    const shelves = [...new Set((bins || []).filter(b => !zoneId || String(b.zone_id) === String(zoneId)).map(b => b.shelf).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    return `<option value="">All Shelves</option>${shelves.map(v => `<option value="${this.escapeAttr(v)}" ${v === current ? 'selected' : ''}>Shelf ${this.escapeAttr(v)}</option>`).join('')}`;
  },

  _whShelfOptions(prefix) {
    const sel = document.getElementById(`${prefix}-filter-shelf`);
    if (!sel) return;
    const zoneId = document.getElementById(`${prefix}-filter-zone`)?.value || '';
    sel.innerHTML = this._whShelfOptionsHtml(this._whAllBins, zoneId, sel.value);
  },

  showBinModal(bin) {
    const zones    = this._whZones    || [];
    const branches = (this._whBranches || []).filter(b => b.active);
    this.showModal(`
      <div class="modal" style="max-width:460px">
        <div class="modal-header">
          <span class="modal-title">${bin?'Edit Bin':'New Bin'}</span>
          <button class="modal-close">✕</button>
        </div>
        <div class="modal-body">
          <div class="input-row">
            <div class="form-group"><label>Bin Code *</label>
              <input id="b-code" placeholder="e.g. Aisle3-Shelf2-BinA" value="${bin?bin.bin_code:''}">
            </div>
            <div class="form-group"><label>Shelf Number</label>
              <input id="b-shelf" placeholder="e.g. 3" value="${bin&&bin.shelf?this.escapeAttr(bin.shelf):''}">
            </div>
            <div class="form-group"><label>Capacity</label>
              <input id="b-cap" type="number" min="0" placeholder="Max units" value="${bin&&bin.capacity?bin.capacity:''}">
            </div>
          </div>
          <div class="input-row">
            <div class="form-group"><label>Zone / Bay</label>
              <select id="b-zone">
                <option value="">No Zone</option>
                ${zones.map(z=>`<option value="${z.id}" ${bin&&bin.zone_id==z.id?'selected':''}>${z.name} — ${z.branch_name}</option>`).join('')}
              </select>
            </div>
            <div class="form-group"><label>Location</label>
              <select id="b-branch">
                <option value="">No Location</option>
                ${branches.map(br=>`<option value="${br.id}" ${bin&&bin.branch_id==br.id?'selected':''}>${br.name}${br.is_warehouse?' 🏭':''}</option>`).join('')}
              </select>
            </div>
          </div>
          <div class="form-group"><label>Description</label>
            <input id="b-desc" placeholder="Optional" value="${bin&&bin.description?bin.description:''}">
          </div>
          ${bin?`<div class="form-group"><label>Status</label>
            <select id="b-active">
              <option value="1" ${bin.active?'selected':''}>Active</option>
              <option value="0" ${!bin.active?'selected':''}>Inactive</option>
            </select></div>`:''}
        </div>
        <div class="modal-footer">
          <button class="btn btn-secondary" onclick="App.closeModal()">Cancel</button>
          <button class="btn btn-primary" onclick="App.saveBin(${bin?bin.id:'null'})">Save Bin</button>
        </div>
      </div>`);
  },

  async saveBin(id) {
    const data = {
      bin_code:    document.getElementById('b-code').value.trim(),
      shelf:       document.getElementById('b-shelf').value.trim()||null,
      zone_id:     document.getElementById('b-zone').value||null,
      branch_id:   document.getElementById('b-branch').value||null,
      description: document.getElementById('b-desc').value.trim()||null,
      capacity:    document.getElementById('b-cap').value||null,
      active:      document.getElementById('b-active') ? parseInt(document.getElementById('b-active').value) : 1,
    };
    if (!data.bin_code) return this.alert('Bin code required','error');
    try {
      if (id) await this.api('PUT',`/warehouse/bins/${id}`,data);
      else    await this.api('POST','/warehouse/bins',data);
      this.alert(id?'Bin updated':'Bin created');
      this.closeModal();
      this.renderWhTab();
    } catch(e) { this.alert(e.message,'error'); }
  },

  async deleteBin(id) {
    if (!confirm('Delete this bin? Remove all product assignments first.')) return;
    try {
      await this.api('DELETE',`/warehouse/bins/${id}`);
      this.alert('Bin deleted');
      this.renderWhTab();
    } catch(e) { this.alert(e.message,'error'); }
  },

  async renderWhAssignments(el) {
    const [assignments, bins, branches, zones] = await Promise.all([
      this.api('GET','/warehouse/assignments'),
      this.api('GET','/warehouse/bins'),
      this.api('GET','/branches'),
      this.api('GET','/warehouse/zones'),
    ]);
    this._whBins     = bins;
    this._whAllBins  = bins;
    this._whBranches = branches;
    el.innerHTML = `
      <div style="margin-bottom:12px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <label style="font-size:13px;color:var(--text-muted)">Filter:</label>
        <select id="asn-filter-zone" onchange="App._whShelfOptions('asn');App.filterAssignments()" style="width:175px">
          <option value="">All Zones / Bays</option>
          ${zones.map(z=>`<option value="${z.id}">${this.escapeAttr(z.name)} (${this.escapeAttr(z.branch_name)})</option>`).join('')}
        </select>
        <select id="asn-filter-shelf" onchange="App.filterAssignments()" style="width:140px">${this._whShelfOptionsHtml(bins)}</select>
        <select id="asn-filter-bin" onchange="App.filterAssignments()" style="width:220px">
          <option value="">All Bins</option>
          ${bins.map(b=>`<option value="${b.id}">${b.bin_code}${b.zone_name?' — '+b.zone_name:''}</option>`).join('')}
        </select>
      </div>
      <table class="table">
        <thead><tr><th>Product</th><th>SKU</th><th>Category</th><th>Bin</th><th>Zone / Bay</th><th>Shelf</th><th>Qty in Bin</th><th>Total Stock</th><th>Primary</th><th></th></tr></thead>
        <tbody id="asn-tbody">${this._renderAsnRows(assignments)}</tbody>
      </table>
      ${assignments.length===0?'<div class="empty-state"><p>No bin assignments yet. Use "+ Assign Product" to place products into bins.</p></div>':''}`;
  },

  _renderAsnRows(rows) {
    if (!rows.length) return '<tr><td colspan="10" style="text-align:center;color:var(--text-muted)">No assignments found</td></tr>';
    return rows.map(a=>`
      <tr>
        <td><strong>${a.product_name}</strong></td>
        <td><span class="badge badge-secondary">${a.sku}</span></td>
        <td style="color:var(--text-muted)">${a.category_name||'—'}</td>
        <td><strong>${a.bin_code}</strong></td>
        <td>${a.zone_name||'—'}</td>
        <td>${this.escapeAttr(a.shelf||'—')}</td>
        <td>
          <input type="number" min="0" value="${a.quantity}" onchange="App.updateAssignmentQty(${a.id},this.value,${a.is_primary ? 1 : 0})"
            style="width:70px;padding:4px 6px;border:1px solid var(--border);border-radius:4px;font-size:13px">
        </td>
        <td>${a.total_stock}</td>
        <td>${a.is_primary?'<span class="badge badge-success">Primary</span>':''}</td>
        <td style="text-align:right">
          <button class="btn btn-sm btn-danger" onclick="App.deleteAssignment(${a.id})">Remove</button>
        </td>
      </tr>`).join('');
  },

  async filterAssignments() {
    const q = new URLSearchParams();
    for (const [k, id] of [['bin_id', 'asn-filter-bin'], ['zone_id', 'asn-filter-zone'], ['shelf', 'asn-filter-shelf']]) {
      const v = document.getElementById(id)?.value;
      if (v) q.set(k, v);
    }
    const rows  = await this.api('GET',`/warehouse/assignments${q.toString() ? '?' + q : ''}`);
    const tbody = document.getElementById('asn-tbody');
    if (tbody) tbody.innerHTML = this._renderAsnRows(rows);
  },

  async updateAssignmentQty(id, qty, isPrimary = 0) {
    try {
      await this.api('PUT',`/warehouse/assignments/${id}`,{ quantity: parseInt(qty)||0, is_primary: !!isPrimary });
    } catch(e) { this.alert(e.message,'error'); }
  },

  async showAssignmentModal() {
    const [products, bins] = await Promise.all([
      this.api('GET','/products'),
      this.api('GET','/warehouse/bins'),
    ]);
    this._whBins = bins;
    this._asnProducts = products.filter(p=>p.active);
    this.showModal(`
      <div class="modal" style="max-width:460px">
        <div class="modal-header">
          <span class="modal-title">Assign Product to Bin</span>
          <button class="modal-close">✕</button>
        </div>
        <div class="modal-body">
          <div class="form-group asn-prod-search-wrap" style="position:relative"><label>Product *</label>
            <input type="text" id="asn-prod-search" placeholder="Search product…" autocomplete="off"
              oninput="App._filterAsnProdOptions(this.value)" onfocus="App._filterAsnProdOptions(this.value)">
            <input type="hidden" id="asn-prod" value="">
            <div id="asn-prod-dd" style="display:none;position:absolute;top:100%;left:0;right:0;background:var(--bg);border:1px solid var(--border);border-radius:6px;box-shadow:0 4px 12px rgba(0,0,0,.18);z-index:200;max-height:220px;overflow-y:auto;margin-top:2px"></div>
          </div>
          <div class="form-group"><label>Bin *</label>
            <select id="asn-bin">
              <option value="">Select bin…</option>
              ${bins.map(b=>`<option value="${b.id}">${b.bin_code}${b.zone_name?' — '+b.zone_name:''}${b.branch_name?' ['+b.branch_name+']':''}</option>`).join('')}
            </select>
          </div>
          <div class="input-row">
            <div class="form-group"><label>Qty in Bin</label>
              <input id="asn-qty" type="number" min="0" value="0">
            </div>
            <div class="form-group"><label>Primary Bin?</label>
              <select id="asn-primary"><option value="0">No</option><option value="1">Yes</option></select>
            </div>
          </div>
        </div>
        <div class="modal-footer">
          <button class="btn btn-secondary" onclick="App.closeModal()">Cancel</button>
          <button class="btn btn-primary" onclick="App.saveAssignment()">Assign</button>
        </div>
      </div>`);
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.asn-prod-search-wrap')) {
        const dd = document.getElementById('asn-prod-dd');
        if (dd) dd.style.display = 'none';
      }
    });
  },

  // Searchable replacement for what used to be a plain <select> of every
  // active product — same pattern as the Quotation item picker.
  // saveAssignment reads asn-prod's value directly (a hidden input here,
  // same id/semantics as the old select).
  _filterAsnProdOptions(query) {
    const dd = document.getElementById('asn-prod-dd');
    if (!dd) return;
    const q = (query || '').toLowerCase().trim();
    const matches = (this._asnProducts || []).filter(p => !q || `${p.name} ${p.sku || ''}`.toLowerCase().includes(q));
    dd.innerHTML = matches.length ? matches.slice(0, 50).map(p => `
      <div class="nav-item" style="padding:8px 10px;cursor:pointer;color:var(--text)" onclick="App._selectAsnProdOption(${p.id})">
        <strong>${p.name}</strong>
        <div style="font-size:11px;color:var(--text-muted)">${p.sku||''}</div>
      </div>`).join('') : `<div style="padding:10px;color:var(--text-muted);font-size:13px">No products found</div>`;
    dd.style.display = '';
  },

  _selectAsnProdOption(productId) {
    const p = (this._asnProducts || []).find(x => x.id === productId);
    if (!p) return;
    const hidden = document.getElementById('asn-prod');
    const searchEl = document.getElementById('asn-prod-search');
    const dd = document.getElementById('asn-prod-dd');
    if (hidden) hidden.value = productId;
    if (searchEl) searchEl.value = `${p.name} (${p.sku||''})`;
    if (dd) dd.style.display = 'none';
  },

  async saveAssignment() {
    const binId = document.getElementById('asn-bin').value;
    const selectedBin = (this._whBins || []).find(b => String(b.id) === binId);
    const data = {
      product_id: document.getElementById('asn-prod').value,
      bin_id:     binId,
      branch_id:  selectedBin?.branch_id || null,
      quantity:   parseInt(document.getElementById('asn-qty').value)||0,
      is_primary: document.getElementById('asn-primary').value==='1',
    };
    if (!data.product_id||!data.bin_id) return this.alert('Product and bin required','error');
    try {
      await this.api('POST','/warehouse/assignments',data);
      this.alert('Product assigned to bin');
      this.closeModal();
      this.renderWhTab();
    } catch(e) { this.alert(e.message,'error'); }
  },

  async deleteAssignment(id) {
    if (!confirm('Remove this product from the bin?')) return;
    try {
      await this.api('DELETE',`/warehouse/assignments/${id}`);
      this.alert('Assignment removed');
      this.renderWhTab();
    } catch(e) { this.alert(e.message,'error'); }
  },

});
