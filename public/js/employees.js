// Employees.
Object.assign(App, {
  // ─── Employees ────────────────────────────────────────────
  async renderEmployees() {
    const employees = await this.api('GET', '/employees?external=1');
    if (this.section !== 'employees') return;
    this._empList = employees;
    const f = this._empFilters || (this._empFilters = { q: '', group: '', branch: '', status: 'active' }) // opens on active employees;
    const esc = v => this.escapeAttr(v ?? '');
    // Choices come from the employees themselves, so every option finds someone.
    const uniq = (key, name) => [...new Map(employees.filter(e => e[key]).map(e => [String(e[key]), e[name]])).entries()].sort((a, b) => String(a[1]).localeCompare(String(b[1])));
    const opts = (list, cur) => list.map(([id, name]) => `<option value="${id}" ${cur === id ? 'selected' : ''}>${esc(name)}</option>`).join('');
    document.getElementById('content').innerHTML = `
      <div class="section-header">
        <h2>Employees</h2>
        <div style="display:flex;gap:8px">
          ${this.can('employees_add') ? '<button class="btn btn-primary" onclick="App.showEmployeeForm()">+ Add Employee</button>' : ''}
        </div>
      </div>
      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:12px">
        <div class="search-bar" style="flex:1 1 280px;max-width:420px">
          <svg viewBox="0 0 24 24" fill="currentColor" width="16" height="16"><path d="M15.5 14h-.79l-.28-.27A6.471 6.471 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/></svg>
          <input type="text" id="emp-search" placeholder="Search name, username or employee #…" value="${esc(f.q)}" oninput="App._empFilterChanged()" style="width:100%">
        </div>
        <select id="emp-group-filter" onchange="App._empFilterChanged()" style="width:auto;flex:0 0 auto" title="Security group">
          <option value="">All Security Groups</option>${opts(uniq('security_group_id', 'security_group_name'), f.group)}
          <option value="none" ${f.group === 'none' ? 'selected' : ''}>No Security Group</option>
        </select>
        <select id="emp-branch-filter" onchange="App._empFilterChanged()" style="width:auto;flex:0 0 auto" title="Default branch">
          <option value="">All Default Branches</option>${opts(uniq('default_branch_id', 'default_branch_name'), f.branch)}
          <option value="none" ${f.branch === 'none' ? 'selected' : ''}>No Default Branch</option>
        </select>
        <select id="emp-status-filter" onchange="App._empFilterChanged()" style="width:auto;flex:0 0 auto" title="Status">
          <option value="" ${f.status === '' ? 'selected' : ''}>All Statuses</option>
          <option value="active" ${f.status === 'active' ? 'selected' : ''}>Active</option>
          <option value="inactive" ${f.status === 'inactive' ? 'selected' : ''}>Inactive</option>
        </select>
        <span id="emp-count" style="font-size:13px;color:var(--text-muted)"></span>
      </div>
      <div class="card">
        <div class="table-wrap">
          <table>
            <thead><tr><th>Employee #</th><th>Name</th><th>Username</th><th>Security Group</th><th>Default Branch</th><th>Branches</th><th>Status</th><th>Actions</th></tr></thead>
            <tbody id="emp-rows"></tbody>
          </table>
        </div>
      </div>`;
    this._empPaintRows();
  },

  _empFilterChanged() {
    const v = id => document.getElementById(id)?.value || '';
    this._empFilters = { q: v('emp-search'), group: v('emp-group-filter'), branch: v('emp-branch-filter'), status: v('emp-status-filter') };
    this._empPaintRows();
  },

  // Search matches every word against name, username and employee #.
  _empPaintRows() {
    const body = document.getElementById('emp-rows');
    if (!body) return;
    const f = this._empFilters || {};
    const words = String(f.q || '').toLowerCase().split(/\s+/).filter(Boolean);
    const match = (val, want) => !want || (want === 'none' ? !val : String(val) === want);
    const all = this._empList || [];
    const rows = all.filter(e => {
      const hay = `${e.first_name || ''} ${e.last_name || ''} ${e.username || ''} ${e.employee_number || ''}`.toLowerCase();
      return words.every(w => hay.includes(w))
        && match(e.security_group_id, f.group)
        && match(e.default_branch_id, f.branch)
        && (!f.status || (f.status === 'active' ? !!e.active : !e.active));
    });
    const esc = v => this.escapeAttr(v ?? '');
    body.innerHTML = rows.map(e => `<tr>
              <td style="font-family:monospace;font-size:12px">${esc(e.employee_number)}</td>
              <td class="fw-600">${esc(e.first_name)} ${esc(e.last_name)}</td>
              <td style="color:var(--text-muted)">${esc(e.username)}</td>
              <td>${e.portal_supplier_id ? `<span class="badge-pill badge-info">Supplier login</span><div style="font-size:11px;color:var(--text-muted)">${esc(e.portal_supplier_name)}</div>` : e.security_group_name ? `<span class="badge-pill badge-purple">${esc(e.security_group_name)}</span>` : '<span style="color:var(--text-muted)">None</span>'}</td>
              <td>${e.default_branch_name ? esc(e.default_branch_name) : '<span style="color:var(--text-muted)">None</span>'}</td>
              <td>${(e.branches||[]).map(b => `<span class="badge-pill badge-teal" style="margin-right:2px">${esc(b.name)}</span>`).join('')||'-'}</td>
              <td><span class="badge-pill ${e.active?'badge-success':'badge-danger'}">${e.active?'Active':'Inactive'}</span></td>
              <td style="white-space:nowrap"><button class="btn btn-secondary btn-sm" onclick="App.showEmployeeForm(${e.id})">${this.can('employees_edit') ? 'Edit' : 'View'}</button>${this.can('employees_add') ? ` <button class="btn btn-secondary btn-sm" title="New employee with this employee's security group, roles and access" onclick="App.showEmployeeForm(null, ${e.id})">Copy</button>` : ''}</td>
            </tr>`).join('') || '<tr><td colspan="8" style="text-align:center;color:var(--text-muted);padding:20px">No employees match these filters</td></tr>';
    const count = document.getElementById('emp-count');
    if (count) count.textContent = rows.length === all.length ? `${all.length} employees` : `${rows.length} of ${all.length} employees`;
  },

  // copyFromId (new employees only) prefills the form from an existing
  // employee — security group, default branch, role flags, skills — and on
  // save the server also copies their branch/drawer access, commission plans
  // and sales targets. Name and login credentials are never copied.
  async showEmployeeForm(id, copyFromId) {
    // Without Edit Employees the form only shows the employee (the Staff
    // Purchases box keeps its own permission).
    const viewOnly = !!id && !this.can('employees_edit');
    const [empList, secGroups, branches, skills, suppliers] = await Promise.all([
      this.api('GET', '/employees?external=1'),
      this.api('GET', '/security-groups'),
      this.api('GET', '/branches'),
      this.api('GET', '/work-orders/skills').catch(() => []),
      this.api('GET', '/suppliers').catch(() => []),
    ]);
    const emp = (id ? empList.find(x => x.id === id) : null) || {};
    const empSkillIds = (emp.skills || []).map(s => s.id);
    this._efEmpList = empList;
    this.showModal(`
      <div class="modal" style="max-width:520px">
        <div class="modal-header"><span class="modal-title">${viewOnly ? 'Employee' : id ? 'Edit Employee' : 'Add Employee'}</span><button class="modal-close">✕</button></div>
        <div class="modal-body">
          ${id ? '' : `<div style="background:var(--bg-secondary,rgba(0,0,0,.03));border:1px solid var(--border);border-radius:6px;padding:10px 12px;margin-bottom:12px">
            <div class="form-group" style="margin-bottom:0"><label>Copy From Existing Employee</label>
              <select id="ef-copy-from" onchange="App.applyEmployeeCopySource(this.value)">
                <option value="">-- Start blank --</option>
                ${empList.filter(x => !x.portal_supplier_id).map(x => `<option value="${x.id}">${x.first_name} ${x.last_name} (${x.employee_number})${x.security_group_name ? ' — ' + x.security_group_name : ''}${x.active ? '' : ' [inactive]'}</option>`).join('')}
              </select>
            </div>
            <div id="ef-copy-opts" style="display:none;margin-top:8px;font-size:13px">
              <div style="color:var(--text-muted);margin-bottom:6px">Security group, default branch, role designations and skills are filled in below. Also copy:</div>
              <div style="display:flex;flex-wrap:wrap;gap:12px">
                <label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-weight:normal"><input type="checkbox" id="ef-copy-branches" checked style="width:16px;height:16px">Branch access</label>
                <label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-weight:normal"><input type="checkbox" id="ef-copy-drawers" checked style="width:16px;height:16px">Cash drawer access</label>
                <label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-weight:normal"><input type="checkbox" id="ef-copy-commissions" checked style="width:16px;height:16px">Commission plans</label>
                <label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-weight:normal"><input type="checkbox" id="ef-copy-targets" checked style="width:16px;height:16px">Sales targets</label>
              </div>
            </div>
          </div>`}
          <div class="input-row">
            <div class="form-group"><label>First Name *</label><input id="ef-first" value="${this.escapeAttr(emp.first_name)}"></div>
            <div class="form-group"><label>Last Name *</label><input id="ef-last" value="${this.escapeAttr(emp.last_name)}"></div>
          </div>
          <div class="form-group"><label>Work Email</label><input id="ef-email" type="email" value="${this.escapeAttr(emp.email || '')}" placeholder="name@company.com"><div style="font-size:11px;color:var(--text-muted);margin-top:3px">Used to email a salesperson when a CRM lead is assigned to them.</div></div>
          <div class="input-row">
            <div class="form-group"><label>Username *</label><input id="ef-user" value="${this.escapeAttr(emp.username)}"></div>
            <div class="form-group"><label>PIN *</label><input type="password" id="ef-pin" placeholder="${id ? 'Leave blank to keep' : 'Enter PIN'}" maxlength="6"></div>
          </div>
          <div style="border-top:1px solid var(--border);margin:8px 0 12px;padding-top:12px">
            <div style="font-size:12px;font-weight:600;color:var(--text-muted);text-transform:uppercase;letter-spacing:.5px;margin-bottom:8px">Login Credentials</div>
            <div class="input-row">
              <div class="form-group"><label>Login Password</label><input type="password" id="ef-password" placeholder="${id ? 'Leave blank to keep' : 'Set login password'}"></div>
              <div class="form-group"><label>Confirm Password</label><input type="password" id="ef-password2" placeholder="Confirm password"></div>
            </div>
            <div class="form-group" style="margin-top:4px">
              <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-weight:normal">
                <input type="checkbox" id="ef-must-change" ${emp.must_change_password?'checked':''} style="width:16px;height:16px;cursor:pointer">
                Require password change on next login
              </label>
            </div>
          </div>
          <div class="form-group"><label>Supplier / Freight Forwarder Login</label>
            <select id="ef-portal" data-searchable onchange="App._efPortalChanged()">
              <option value="">-- No, this is a member of staff --</option>
              ${(emp.portal_supplier_id && !suppliers.some(s => s.id === emp.portal_supplier_id) ? [{ id: emp.portal_supplier_id, name: emp.portal_supplier_name }, ...suppliers] : suppliers).map(s => `<option value="${s.id}" ${emp.portal_supplier_id === s.id ? 'selected' : ''}>${this.escapeAttr(s.name)}</option>`).join('')}
            </select>
            <div style="font-size:11px;color:var(--text-muted);margin-top:3px">For someone outside the company: they see only the purchase orders made out or assigned to this supplier, and sign in with a password, not a PIN.</div>
          </div>
          <div class="input-row">
            <div class="form-group"><label>Security Group</label>
              <select id="ef-sg">
                <option value="">-- None (Home page only) --</option>
                ${secGroups.map(g => `<option value="${g.id}" ${emp.security_group_id===g.id?'selected':''}>${g.name}</option>`).join('')}
              </select>
            </div>
            <div class="form-group"><label>Status</label>
              <select id="ef-active">
                <option value="1" ${emp.active!==0?'selected':''}>Active</option>
                <option value="0" ${emp.active===0?'selected':''}>Inactive</option>
              </select>
            </div>
          </div>
          <div class="form-group"><label>Default Branch</label>
            <select id="ef-branch">
              <option value="">-- None --</option>
              ${branches.map(b => `<option value="${b.id}" ${emp.default_branch_id===b.id?'selected':''}>${b.name}</option>`).join('')}
            </select>
          </div>
          <div class="input-row">
            <div class="form-group">
              <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-weight:normal">
                <input type="checkbox" id="ef-driver" ${emp.is_driver?'checked':''} style="width:16px;height:16px;cursor:pointer">
                Designated driver (rental delivery/pickup)
              </label>
            </div>
            <div class="form-group">
              <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-weight:normal">
                <input type="checkbox" id="ef-operator" ${emp.is_operator?'checked':''} style="width:16px;height:16px;cursor:pointer">
                Rental equipment operator
              </label>
            </div>
          </div>
          <div class="input-row">
            <div class="form-group">
              <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-weight:normal">
                <input type="checkbox" id="ef-security" ${emp.is_security?'checked':''} style="width:16px;height:16px;cursor:pointer">
                Security (verifies rental issue/return)
              </label>
            </div>
            <div class="form-group">
              <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-weight:normal">
                <input type="checkbox" id="ef-salesperson" ${emp.is_salesperson?'checked':''} style="width:16px;height:16px;cursor:pointer">
                Salesperson (Dashboard/CRM/Commissions scoped to their own records only)
              </label>
            </div>
          </div>
          ${skills.length ? `<div style="border-top:1px solid var(--border);margin:8px 0 0;padding-top:12px">
            <div style="font-size:12px;font-weight:600;color:var(--text-muted);text-transform:uppercase;letter-spacing:.5px;margin-bottom:8px">Technician Skills</div>
            <div style="display:flex;flex-wrap:wrap;gap:10px">
              ${skills.map(s => `<label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-weight:normal;font-size:13px">
                <input type="checkbox" class="ef-skill" value="${s.id}" ${empSkillIds.includes(s.id)?'checked':''} style="width:16px;height:16px;cursor:pointer">
                ${s.name}
              </label>`).join('')}
            </div>
          </div>` : ''}
          ${id ? `<div style="border-top:1px solid var(--border);margin:12px 0 0;padding-top:12px">
            <div style="font-size:12px;font-weight:600;color:var(--text-muted);text-transform:uppercase;letter-spacing:.5px;margin-bottom:8px">Staff Purchases</div>
            <div id="ef-staff-box"><div style="font-size:12px;color:var(--text-muted)">Loading…</div></div>
          </div>` : ''}
          ${id && this.can('employees_edit') ? `<div style="border-top:1px solid var(--border);margin:12px 0 0;padding-top:12px">
            <div style="font-size:12px;font-weight:600;color:var(--text-muted);text-transform:uppercase;letter-spacing:.5px;margin-bottom:8px">Approval Signature</div>
            <div id="ef-sig-box"><div style="font-size:12px;color:var(--text-muted)">Loading…</div></div>
          </div>` : ''}
        </div>
        <div class="modal-footer">
          <button class="btn btn-secondary" onclick="App.closeModal()">${viewOnly ? 'Close' : 'Cancel'}</button>
          ${viewOnly ? '' : `<button class="btn btn-primary" onclick="App.saveEmployee(${id||'null'})">Save</button>`}
        </div>
      </div>`);
    // Before the Staff Purchases box loads, so its own controls stay usable.
    if (viewOnly) document.getElementById('ef-first').closest('.modal-body').querySelectorAll('input,select,textarea').forEach(el => { el.disabled = true; });
    if (!viewOnly) this._efPortalChanged();
    if (id && this.can('employees_edit')) this._loadEmployeeSignature(id);
    if (id) this._loadStaffAccount(id);
    if (!id && copyFromId) {
      document.getElementById('ef-copy-from').value = String(copyFromId);
      this.applyEmployeeCopySource(copyFromId);
    }
  },

  // A supplier login has no group, branch, PIN or staff roles (the server clears them).
  _efPortalChanged() {
    const on = !!document.getElementById('ef-portal').value;
    for (const id of ['ef-sg', 'ef-branch', 'ef-pin', 'ef-driver', 'ef-operator', 'ef-security', 'ef-salesperson']) document.getElementById(id).disabled = on;
    document.querySelectorAll('.ef-skill').forEach(el => { el.disabled = on; });
  },

  // Fills the Add Employee form's non-personal fields from an existing
  // employee. Leaves name, username, PIN and password untouched.
  applyEmployeeCopySource(srcId) {
    const src = (this._efEmpList || []).find(x => x.id === parseInt(srcId));
    document.getElementById('ef-copy-opts').style.display = src ? '' : 'none';
    if (!src) return;
    document.getElementById('ef-sg').value = src.security_group_id || '';
    document.getElementById('ef-branch').value = src.default_branch_id || '';
    document.getElementById('ef-driver').checked = !!src.is_driver;
    document.getElementById('ef-operator').checked = !!src.is_operator;
    document.getElementById('ef-security').checked = !!src.is_security;
    document.getElementById('ef-salesperson').checked = !!src.is_salesperson;
    const skillIds = (src.skills || []).map(s => s.id);
    document.querySelectorAll('.ef-skill').forEach(el => { el.checked = skillIds.includes(parseInt(el.value)); });
  },

  async saveEmployee(id) {
    const password = document.getElementById('ef-password').value;
    const password2 = document.getElementById('ef-password2').value;
    if (password && password !== password2) { this.alert('Passwords do not match', 'error'); return; }
    const data = {
      first_name: document.getElementById('ef-first').value.trim(),
      last_name: document.getElementById('ef-last').value.trim(),
      username: document.getElementById('ef-user').value.trim(),
      email: document.getElementById('ef-email').value.trim(),
      pin: document.getElementById('ef-pin').value || undefined,
      password: password || undefined,
      must_change_password: document.getElementById('ef-must-change').checked ? 1 : 0,
      active: parseInt(document.getElementById('ef-active').value),
      portal_supplier_id: parseInt(document.getElementById('ef-portal').value) || null,
      security_group_id: parseInt(document.getElementById('ef-sg').value) || null,
      default_branch_id: parseInt(document.getElementById('ef-branch').value) || null,
      is_driver: document.getElementById('ef-driver').checked ? 1 : 0,
      is_operator: document.getElementById('ef-operator').checked ? 1 : 0,
      is_security: document.getElementById('ef-security').checked ? 1 : 0,
      is_salesperson: document.getElementById('ef-salesperson').checked ? 1 : 0,
      skill_ids: Array.from(document.querySelectorAll('.ef-skill:checked')).map(el => parseInt(el.value)),
    };
    if (!data.pin) delete data.pin;
    if (!data.password) delete data.password;
    const copyFrom = !id && parseInt(document.getElementById('ef-copy-from')?.value);
    if (copyFrom) {
      data.copy_from_id = copyFrom;
      data.copy_options = {
        branches: document.getElementById('ef-copy-branches').checked,
        drawers: document.getElementById('ef-copy-drawers').checked,
        commissions: document.getElementById('ef-copy-commissions').checked,
        targets: document.getElementById('ef-copy-targets').checked,
      };
    }
    try {
      if (id) await this.api('PUT', `/employees/${id}`, data);
      else await this.api('POST', '/employees', { ...data, pin: data.pin || '0000' });
      this.closeModal();
      this.alert(id ? 'Employee updated' : 'Employee created');
      this.renderEmployees();
    } catch (e) { this.alert(e.message, 'error'); }
  },

  // ─── Staff purchases (lib/staffPurchases.js) ──────────────
  // The employee form's Staff Purchases box: their staff account (a cash
  // customer in their name), limit tier and this period's use.
  async _loadStaffAccount(id) {
    const box = document.getElementById('ef-staff-box');
    if (!box) return;
    let d;
    try { d = await this.api('GET', `/employees/${id}/staff-account`); }
    catch (e) { box.innerHTML = `<div style="font-size:12px;color:var(--danger)">${this.escapeAttr(e.message)}</div>`; return; }
    this._renderStaffAccount(id, d);
  },

  _renderStaffAccount(id, d) {
    const box = document.getElementById('ef-staff-box');
    if (!box) return;
    const edit = this.can('employees_staff_accounts');
    const set = d.settings;
    const per = set.period === 'year' ? 'year' : 'month';
    const tierLimit = d.tier === 'manager' ? set.limit_manager : set.limit_staff;
    const st = d.status;
    const account = d.customer
      ? `<div style="font-size:13px;margin-bottom:8px">Account <strong>${this.escapeAttr(d.customer.customer_number)}</strong> — ${this.escapeAttr(`${d.customer.first_name} ${d.customer.last_name}`.trim())}
          ${edit ? ` <button class="btn btn-secondary btn-sm" style="margin-left:6px" onclick="App._unlinkStaffAccount(${id})">Unlink</button>` : ''}</div>
         ${st ? `<div style="font-size:12px;color:var(--text-muted);margin-bottom:10px">${this.escapeAttr(st.period_label)}: used <strong>${this.fmt(st.used)}</strong> of ${this.fmt(st.limit)} (before tax) — <strong>${this.fmt(st.remaining)}</strong> left (${st.sales} sale${st.sales === 1 ? '' : 's'}).</div>` : ''}`
      : `<div style="font-size:12px;color:var(--text-muted);margin-bottom:8px">No staff account yet. Staff purchases are rung up at the POS on this account: ${set.discount_pct}% off, paid by cash or card.</div>
         ${edit ? `<div class="input-row" style="align-items:flex-end;margin-bottom:10px">
           <button class="btn btn-secondary btn-sm" onclick="App._createStaffAccount(${id})">Create Staff Account</button>
           <div class="form-group" style="flex:1;margin-bottom:0"><label>or link existing customer #</label><input id="ef-staff-link" placeholder="e.g. CUST-0123"></div>
           <button class="btn btn-secondary btn-sm" onclick="App._createStaffAccount(${id}, true)">Link</button>
         </div>` : ''}`;
    box.innerHTML = `${account}
      <div class="input-row" style="align-items:flex-end">
        <div class="form-group" style="margin-bottom:0"><label>Limit Tier</label>
          <select id="ef-staff-tier" ${edit ? '' : 'disabled'}>
            <option value="staff" ${d.tier === 'staff' ? 'selected' : ''}>Staff — ${this.fmt(set.limit_staff)} a ${per}</option>
            <option value="manager" ${d.tier === 'manager' ? 'selected' : ''}>Manager — ${this.fmt(set.limit_manager)} a ${per}</option>
          </select></div>
        <div class="form-group" style="margin-bottom:0"><label>Personal limit (blank = tier's ${this.fmt(tierLimit)})</label>
          <input id="ef-staff-limit" type="number" min="0" step="0.01" value="${d.own_limit ?? ''}" ${edit ? '' : 'disabled'}></div>
        ${edit ? `<button class="btn btn-secondary btn-sm" onclick="App._saveStaffPurchase(${id})">Save Limit</button>` : ''}
      </div>`;
  },

  async _createStaffAccount(id, link) {
    let customer_id;
    if (link) {
      const q = document.getElementById('ef-staff-link')?.value.trim();
      if (!q) { this.alert('Enter the customer number to link', 'warning'); return; }
      try {
        const found = await this.api('GET', `/customers?search=${encodeURIComponent(q)}&limit=20`);
        const list = Array.isArray(found) ? found : (found.customers || found.rows || []);
        const c = list.find(x => String(x.customer_number).toLowerCase() === q.toLowerCase());
        if (!c) { this.alert(`No customer numbered ${q}`, 'error'); return; }
        customer_id = c.id;
      } catch (e) { this.alert(e.message, 'error'); return; }
    }
    try {
      const d = await this.api('POST', `/employees/${id}/staff-account`, customer_id ? { customer_id } : {});
      this.alert(`Staff account ${d.customer.customer_number} ${link ? 'linked' : 'created'}`, 'success');
      this._renderStaffAccount(id, d);
    } catch (e) { this.alert(e.message, 'error'); }
  },

  async _unlinkStaffAccount(id) {
    if (!confirm('Unlink this staff account? The customer and its sales stay; it just stops getting the staff discount and limit.')) return;
    try { this._renderStaffAccount(id, await this.api('DELETE', `/employees/${id}/staff-account`)); this.alert('Staff account unlinked'); }
    catch (e) { this.alert(e.message, 'error'); }
  },

  async _saveStaffPurchase(id) {
    try {
      const d = await this.api('PUT', `/employees/${id}/staff-purchase`, {
        tier: document.getElementById('ef-staff-tier').value,
        limit: document.getElementById('ef-staff-limit').value,
      });
      this._renderStaffAccount(id, d);
      this.alert('Staff purchase limit saved', 'success');
    } catch (e) { this.alert(e.message, 'error'); }
  },

  // Employees → Staff Purchases: every staff account for a month (or year).
  // Accounts → Staff Purchases: every staff account's purchases, limit used
  // and staff discount for a period (GET /employees/staff-purchases), searched
  // and filtered on the page. Filters live in App._sprFilters.
  async renderStaffPurchases(period) {
    const c = document.getElementById('content');
    c.innerHTML = '<div class="empty-state"><p>Loading...</p></div>';
    let r;
    try { r = await this.api('GET', `/employees/staff-purchases${period ? `?period=${encodeURIComponent(period)}` : ''}`); }
    catch (e) { c.innerHTML = `<div class="empty-state"><p>${this.escapeAttr(e.message)}</p></div>`; return; }
    if (this.section !== 'staff-purchases') return;
    this._staffReport = r;
    const f = this._sprFilters || (this._sprFilters = { q: '', tier: '', branch: '', usage: '', status: 'active' });
    const esc = v => this.escapeAttr(v ?? '');
    const yearly = r.period === 'year';
    const branches = [...new Map(r.accounts.filter(a => a.default_branch_id).map(a => [String(a.default_branch_id), a.default_branch_name])).entries()].sort((a, b) => String(a[1]).localeCompare(String(b[1])));
    const sel = (val, cur) => val === cur ? 'selected' : '';
    c.innerHTML = `
      <div class="section-header"><h2>Staff Purchases — ${esc(r.period_label)}</h2>
        <div style="display:flex;gap:8px;align-items:center">
          ${yearly ? `<input id="spr-period" type="number" min="2000" max="2100" value="${r.period_key}" style="width:110px">` : `<input id="spr-period" type="month" value="${r.period_key}" style="width:170px">`}
          <button class="btn btn-secondary" onclick="App.renderStaffPurchases(document.getElementById('spr-period').value)">Show</button>
          <button class="btn btn-secondary" onclick="App._staffPurchasesCsv()">CSV</button>
        </div>
      </div>
      <p style="font-size:12px;color:var(--text-muted);margin:0 0 10px">${r.discount_pct}% staff discount${r.discount_min > 0 ? ` on purchases of ${this.fmt(r.discount_min)} or more (before tax)` : ''}, paid by cash or card. Limits are before tax and per ${yearly ? 'year' : 'month'}; returns in the period give limit back.</p>
      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:12px">
        <div class="search-bar" style="flex:1 1 260px;max-width:400px">
          <svg viewBox="0 0 24 24" fill="currentColor" width="16" height="16"><path d="M15.5 14h-.79l-.28-.27A6.471 6.471 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/></svg>
          <input type="text" id="spr-search" placeholder="Search name, employee # or account #…" value="${esc(f.q)}" oninput="App._sprFilterChanged()" style="width:100%">
        </div>
        <select id="spr-tier" onchange="App._sprFilterChanged()" style="width:auto;flex:0 0 auto" title="Tier">
          <option value="">All Tiers</option><option value="staff" ${sel('staff', f.tier)}>Staff</option><option value="manager" ${sel('manager', f.tier)}>Manager</option>
        </select>
        <select id="spr-branch" onchange="App._sprFilterChanged()" style="width:auto;flex:0 0 auto" title="Employee's default branch">
          <option value="">All Default Branches</option>${branches.map(([id, name]) => `<option value="${id}" ${sel(id, f.branch)}>${esc(name)}</option>`).join('')}
          <option value="none" ${sel('none', f.branch)}>No Default Branch</option>
        </select>
        <select id="spr-usage" onchange="App._sprFilterChanged()" style="width:auto;flex:0 0 auto" title="Purchases this period">
          <option value="">Any Activity</option>
          <option value="bought" ${sel('bought', f.usage)}>Bought this period</option>
          <option value="none" ${sel('none', f.usage)}>No purchases</option>
          <option value="near" ${sel('near', f.usage)}>80%+ of limit used</option>
          <option value="reached" ${sel('reached', f.usage)}>Limit reached</option>
        </select>
        <select id="spr-status" onchange="App._sprFilterChanged()" style="width:auto;flex:0 0 auto" title="Employee status">
          <option value="" ${sel('', f.status)}>All Statuses</option><option value="active" ${sel('active', f.status)}>Active</option><option value="inactive" ${sel('inactive', f.status)}>Inactive</option>
        </select>
        <span id="spr-count" style="font-size:13px;color:var(--text-muted)"></span>
      </div>
      <div class="card"><div class="table-wrap"><table>
        <thead><tr><th>Employee</th><th>Account</th><th>Default Branch</th><th>Tier</th><th class="text-right">Limit (pre-tax)</th><th class="text-right">Sales</th><th class="text-right">Purchases</th><th class="text-right">Returns</th><th class="text-right">Used</th><th class="text-right">Remaining</th><th class="text-right">Discount Given</th></tr></thead>
        <tbody id="spr-rows"></tbody>
        <tfoot id="spr-foot"></tfoot>
      </table></div></div>`;
    this._sprPaint();
  },

  _sprFilterChanged() {
    const v = id => document.getElementById(id)?.value || '';
    this._sprFilters = { q: v('spr-search'), tier: v('spr-tier'), branch: v('spr-branch'), usage: v('spr-usage'), status: v('spr-status') };
    this._sprPaint();
  },

  _sprRows() {
    const r = this._staffReport;
    if (!r) return [];
    const f = this._sprFilters || {};
    const words = String(f.q || '').toLowerCase().split(/\s+/).filter(Boolean);
    return r.accounts.filter(a => {
      const hay = `${a.employee_name || ''} ${a.employee_number || ''} ${a.customer_number || ''}`.toLowerCase();
      if (!words.every(w => hay.includes(w))) return false;
      if (f.tier && a.tier !== f.tier) return false;
      if (f.branch && (f.branch === 'none' ? a.default_branch_id : String(a.default_branch_id) !== f.branch)) return false;
      if (f.status && (f.status === 'active') !== !!a.employee_active) return false;
      const used = Number(a.used) || 0, limit = Number(a.limit) || 0;
      if (f.usage === 'bought' && !(Number(a.sales) > 0)) return false;
      if (f.usage === 'none' && Number(a.sales) > 0) return false;
      if (f.usage === 'near' && !(limit > 0 && used >= limit * 0.8)) return false;
      if (f.usage === 'reached' && !(Number(a.remaining) <= 0)) return false;
      return true;
    });
  },

  _sprPaint() {
    const body = document.getElementById('spr-rows');
    const r = this._staffReport;
    if (!body || !r) return;
    const esc = v => this.escapeAttr(v ?? '');
    const rows = this._sprRows();
    body.innerHTML = rows.map(a => `<tr${a.employee_active ? '' : ' style="opacity:.6"'}>
        <td class="fw-600">${esc(a.employee_name)}${a.employee_active ? '' : ' <span class="badge-pill badge-danger">Inactive</span>'}<div style="font-size:11px;color:var(--text-muted);font-weight:normal">${esc(a.employee_number)}</div></td>
        <td style="font-family:monospace;font-size:12px">${esc(a.customer_number)}</td>
        <td>${a.default_branch_name ? esc(a.default_branch_name) : '<span style="color:var(--text-muted)">None</span>'}</td>
        <td>${a.tier === 'manager' ? 'Manager' : 'Staff'}${a.own_limit ? ' (personal)' : ''}</td>
        <td class="text-right">${this.fmt(a.limit)}</td>
        <td class="text-right">${a.sales}</td>
        <td class="text-right">${this.fmt(a.purchases)}</td>
        <td class="text-right">${a.returns ? '-' + this.fmt(a.returns) : '—'}</td>
        <td class="text-right fw-600">${this.fmt(a.used)}</td>
        <td class="text-right" style="color:${a.remaining <= 0 ? 'var(--danger)' : 'inherit'}">${this.fmt(a.remaining)}</td>
        <td class="text-right">${this.fmt(a.discount_given)}</td>
      </tr>`).join('') || `<tr><td colspan="11" style="text-align:center;color:var(--text-muted);padding:20px">${r.accounts.length ? 'No staff accounts match these filters' : "No staff accounts yet — create one from an employee's form (Edit → Staff Purchases)."}</td></tr>`;
    const tot = k => rows.reduce((s, a) => s + (Number(a[k]) || 0), 0);
    document.getElementById('spr-foot').innerHTML = rows.length ? `<tr class="fw-600"><td colspan="5">Total</td><td class="text-right">${tot('sales')}</td><td class="text-right">${this.fmt(tot('purchases'))}</td><td class="text-right">${tot('returns') ? '-' + this.fmt(tot('returns')) : '—'}</td><td class="text-right">${this.fmt(tot('used'))}</td><td></td><td class="text-right">${this.fmt(tot('discount_given'))}</td></tr>` : '';
    const count = document.getElementById('spr-count');
    if (count) count.textContent = rows.length === r.accounts.length ? `${rows.length} staff accounts` : `${rows.length} of ${r.accounts.length} staff accounts`;
  },

  // The CSV holds the rows on screen (search and filters applied).
  _staffPurchasesCsv() {
    const r = this._staffReport;
    if (!r) return;
    const head = ['employee', 'employee_number', 'account', 'default_branch', 'tier', 'limit', 'sales', 'purchases', 'returns', 'used', 'remaining', 'discount_given'];
    const q = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = [head.join(',')].concat(this._sprRows().map(a => [a.employee_name, a.employee_number, a.customer_number, a.default_branch_name, a.tier, a.limit, a.sales, a.purchases, a.returns, a.used, a.remaining, a.discount_given].map(q).join(',')));
    const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `staff-purchases-${r.period_key}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  },

});
