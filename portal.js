(function () {
  'use strict';

  const state = {
    user: null,
    config: null,
    view: 'dashboard',
    currency: 'USD',
    lang: localStorage.getItem('ironline_lang') || 'en',
    theme: localStorage.getItem('ironline_theme') || 'light',
    simOffline: false,
    cache: {},
    toastTimer: 0
  };

  // Minimal high-clarity Hindi / English UI dictionary (especially practical for Drivers & Dispatch!)
  const HI = {
    'Admin Dashboard': 'एडमिन डैशबोर्ड',
    'My Dashboard': 'मेरा डैशबोर्ड',
    'Notifications': 'सूचनाएं',
    'Reports & Analytics': 'रिपोर्ट व एनालिटिक्स',
    'AR Aging & Credit': 'बकाया एजिंग व क्रेडिट',
    'Shipments & Booking': 'शिपमेंट व बुकिंग',
    'My Shipments & Book': 'मेरे शिपमेंट व बुकिंग',
    'Quote Requests': 'कोट अनुरोध',
    'Trips & Dispatch': 'ट्रिप व डिस्पैच',
    'My Trips & Dispatch': 'मेरी ट्रिप्स व डिस्पैच',
    'Live GPS Tracking': 'लाइव GPS ट्रैकिंग',
    'Live GPS Ping': 'लाइव GPS पिंग',
    'Routes': 'रूट्स',
    'AI Route Optimizer': 'AI रूट ऑप्टिमाइज़र',
    '3D CBM Load Calc': '3D CBM लोड कैल्क',
    'Scan QR Label': 'QR लेबल स्कैन',
    'Delivery Proof (OTP/Photo)': 'डिलीवरी प्रूफ (OTP/फोटो)',
    'Fleet & Maintenance': 'फ्लीट व मेंटेनेंस',
    'Vehicles': 'वाहन',
    'Drivers': 'ड्राइवर',
    'Driver Payouts': 'ड्राइवर पेआउट',
    'My Payouts': 'मेरा पेआउट',
    'Warehouses': 'गोदाम',
    'Inventory': 'इन्वेंटरी',
    'Tax Invoices & GST': 'टैक्स इनवॉइस व GST',
    'Invoices & Pay Now': 'इनवॉइस व भुगतान',
    'Payments': 'भुगतान',
    'Payment History': 'भुगतान इतिहास',
    'Expenses': 'खर्चे',
    'Vendors': 'वेंडर',
    'Customers': 'ग्राहक',
    'Documents': 'दस्तावेज़',
    'Support & Complaints': 'सपोर्ट व शिकायत',
    'Users & Roles': 'यूज़र व रोल',
    'Audit Log': 'ऑडिट लॉग',
    'Security & Backup': 'सुरक्षा व बैकअप',
    'Sign Out': 'लॉग आउट',
    'Public Site': 'पब्लिक साइट',
    'Alerts': 'अलर्ट',
    'Dark': 'डार्क',
    'Light': 'लाइट',
    'Search ⌘K': 'खोजें ⌘K'
  };
  function tr(text) {
    return state.lang === 'hi' && HI[text] ? HI[text] : text;
  }
  function applyTheme() {
    document.body.setAttribute('data-theme', state.theme);
    const btn = document.getElementById('theme-toggle');
    if (btn) btn.textContent = tr(state.theme === 'dark' ? 'Light' : 'Dark');
  }
  function applyChromeI18n() {
    const outBtn = document.getElementById('logout-btn');
    if (outBtn) outBtn.textContent = tr('Sign Out');
    const pub = document.querySelector('.topbar-actions a[href="/"]');
    if (pub) pub.textContent = tr('Public Site');
    const cmdk = document.getElementById('cmdk-btn');
    if (cmdk) cmdk.textContent = tr('Search ⌘K');
    applyTheme();
  }

  const OFFLINE_KEY = 'ironline_offline_queue_v1';
  function getQueue() {
    try { return JSON.parse(localStorage.getItem(OFFLINE_KEY) || '[]'); } catch (_) { return []; }
  }
  function setQueue(q) {
    try { localStorage.setItem(OFFLINE_KEY, JSON.stringify(q)); } catch (_) {}
    const btn = document.getElementById('sync-btn');
    const cnt = document.getElementById('sync-count');
    if (btn && cnt) {
      cnt.textContent = String(q.length);
      btn.classList.toggle('hidden', q.length === 0);
    }
  }
  function enqueueOffline(label, path, body) {
    const q = getQueue();
    q.push({ id: Date.now(), label, path, body });
    setQueue(q);
    toast('Saved offline (' + label + ') — queued for sync');
  }
  async function flushQueue() {
    if (state.simOffline || !navigator.onLine) {
      toast('Still offline — reconnect before syncing', true);
      return;
    }
    const q = getQueue();
    if (!q.length) return;
    let ok = 0;
    const remaining = [];
    for (const item of q) {
      try {
        await api(item.path, { method: 'POST', body: item.body });
        ok++;
      } catch (_) {
        remaining.push(item);
      }
    }
    setQueue(remaining);
    toast('Synced ' + ok + ' queued action(s)' + (remaining.length ? ' · ' + remaining.length + ' failed' : ''));
    loadView(state.view);
  }
  window.addEventListener('online', () => { if (getQueue().length) flushQueue(); });

  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  function h(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach((k) => {
        if (k === 'class') node.className = attrs[k];
        else if (k === 'text') node.textContent = attrs[k];
        else if (k.startsWith('on') && typeof attrs[k] === 'function') node.addEventListener(k.slice(2), attrs[k]);
        else if (attrs[k] !== null && attrs[k] !== undefined && attrs[k] !== false) node.setAttribute(k, attrs[k] === true ? '' : String(attrs[k]));
      });
    }
    if (children !== undefined && children !== null) {
      (Array.isArray(children) ? children : [children]).forEach((c) => {
        if (c === null || c === undefined || c === false) return;
        node.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
      });
    }
    return node;
  }

  function toast(msg, isError) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.style.borderLeftColor = isError ? '#e74c3c' : '#c94032';
    el.classList.remove('hidden');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => el.classList.add('hidden'), 4200);
  }

  async function api(path, opts) {
    const options = Object.assign({ method: 'GET', headers: {} }, opts || {});
    if (options.body && typeof options.body !== 'string') {
      options.headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(options.body);
    }
    const res = await fetch(path, options);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ('Request failed (' + res.status + ')'));
    return data;
  }

  function money(v) {
    const cur = state.currency || (state.config && state.config.currency) || 'USD';
    const fx = (state.config && state.config.fx && state.config.fx[cur]) || 1;
    const sym = cur === 'INR' ? '₹' : cur === 'EUR' ? '€' : cur === 'GBP' ? '£' : '$';
    return sym + (Number(v || 0) * fx).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  async function renderComplianceBanner(root) {
    try {
      const r = await api('/api/compliance/alerts');
      if (!r.alerts || !r.alerts.length) return;
      root.appendChild(h('div', { class: 'alert-banner' }, [
        h('strong', { text: 'Compliance Expiry Alerts (' + r.alerts.length + ')' }),
        ...r.alerts.slice(0, 5).map((a) => h('div', {
          text: (a.days_left < 0 ? 'EXPIRED: ' : 'Due in ' + a.days_left + 'd: ') + a.label + ' (' + a.expiry_date + ')'
        }))
      ]));
    } catch (_) {}
  }

  function statusPill(st) {
    const s = String(st || '').toLowerCase();
    let cls = 'pill-muted';
    if (['paid', 'delivered', 'completed', 'available', 'resolved', 'approved', 'converted'].includes(s)) cls = 'pill-ok';
    else if (['partial', 'customs', 'in_progress', 'maintenance', 'scheduled', 'warning'].includes(s)) cls = 'pill-warn';
    else if (['urgent', 'high', 'overdue', 'cancelled', 'open', 'on_trip'].includes(s)) cls = 'pill-accent';
    return h('span', { class: 'pill ' + cls, text: s.replace(/_/g, ' ') });
  }

  function field(label, inputEl) {
    return h('label', { class: 'field' }, [h('span', { text: label }), inputEl]);
  }

  function dataTable(headers, rows) {
    const thead = h('thead', null, h('tr', null, headers.map((hd) => h('th', { class: hd.cls || '', text: hd.label || hd }))));
    const tbody = h('tbody', null, rows.length ? rows : [h('tr', null, h('td', { colspan: headers.length, style: 'color:#6c6866', text: 'No records yet.' }))]);
    return h('div', { class: 'table-wrap' }, h('table', null, [thead, tbody]));
  }

  function fileToDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error('Could not read file'));
      reader.readAsDataURL(file);
    });
  }

  // Navigation definition per role
  function navSectionsForRole(role) {
    if (role === 'customer') {
      return [
        { group: 'Customer Portal', items: [
          ['dashboard', 'My Dashboard'],
          ['shipments', 'My Shipments & Book'],
          ['invoices', 'Invoices & Pay Now'],
          ['payments', 'Payment History'],
          ['documents', 'Documents'],
          ['tickets', 'Support & Complaints'],
          ['notifications', 'Notifications'],
          ['security', 'Security & Backup']
        ] }
      ];
    }
    if (role === 'driver') {
      return [
        { group: 'Driver Portal (PWA)', items: [
          ['dashboard', 'My Dashboard'],
          ['trips', 'My Trips & Dispatch'],
          ['gps', 'Live GPS Ping'],
          ['scan', 'Scan QR Label'],
          ['pod', 'Delivery Proof (OTP/Photo)'],
          ['payouts', 'My Payouts'],
          ['notifications', 'Notifications'],
          ['security', 'Security & Backup']
        ] }
      ];
    }
    const sections = [
      { group: 'Overview', items: [
        ['dashboard', 'Admin Dashboard'],
        ['notifications', 'Notifications'],
        ['reports', 'Reports & Analytics'],
        ['aging', 'AR Aging & Credit']
      ] },
      { group: 'Operations', items: [
        ['shipments', 'Shipments & Booking'],
        ['quotes', 'Quote Requests'],
        ['trips', 'Trips & Dispatch'],
        ['gps', 'Live GPS Tracking'],
        ['routes', 'Routes'],
        ['ai-route', 'AI Route Optimizer'],
        ['cbm', '3D CBM Load Calc'],
        ['scan', 'Scan QR Label'],
        ['pod', 'Delivery Proof (OTP/Photo)']
      ] },
      { group: 'Fleet & Warehousing', items: [
        ['fleet', 'Fleet & Maintenance'],
        ['vehicles', 'Vehicles'],
        ['drivers', 'Drivers'],
        ['payouts', 'Driver Payouts'],
        ['warehouses', 'Warehouses'],
        ['inventory', 'Inventory']
      ] },
      { group: 'Finance & Tax', items: [
        ['invoices', 'Tax Invoices & GST'],
        ['payments', 'Payments'],
        ['expenses', 'Expenses'],
        ['vendors', 'Vendors']
      ] },
      { group: 'CRM & Admin', items: [
        ['customers', 'Customers'],
        ['documents', 'Documents'],
        ['tickets', 'Support & Complaints']
      ] }
    ];
    if (role === 'admin') {
      sections[sections.length - 1].items.push(['users', 'Users & Roles']);
      sections[sections.length - 1].items.push(['audit', 'Audit Log']);
    }
    sections[sections.length - 1].items.push(['security', 'Security & Backup']);
    return sections;
  }

  function renderNav() {
    const nav = document.getElementById('sb-nav');
    nav.innerHTML = '';
    navSectionsForRole(state.user.role).forEach((sec) => {
      nav.appendChild(h('div', { class: 'sb-group', text: sec.group }));
      sec.items.forEach(([key, label]) => {
        nav.appendChild(h('button', {
          type: 'button',
          class: 'sb-item' + (state.view === key ? ' active' : ''),
          onclick: () => {
            state.view = key;
            document.getElementById('sidebar').classList.remove('is-open');
            renderNav();
            loadView(key, tr(label));
          }
        }, tr(label)));
      });
    });
  }

  async function refreshNotifBadge() {
    try {
      const r = await api('/api/notifications');
      const badge = document.getElementById('notif-count');
      badge.textContent = String(r.unread || 0);
      badge.classList.toggle('hidden', !(r.unread > 0));
    } catch (_) {}
  }

  async function loadView(key, titleOverride) {
    const root = document.getElementById('view-root');
    root.innerHTML = '';
    root.appendChild(h('p', { style: 'color:#6c6866', text: 'Loading...' }));
    if (titleOverride) document.getElementById('view-title').textContent = titleOverride;
    try {
      const fn = views[key] || views.dashboard;
      root.innerHTML = '';
      await fn(root);
      refreshNotifBadge();
    } catch (err) {
      root.innerHTML = '';
      root.appendChild(h('div', { class: 'card', style: 'border-left:4px solid #c94032' }, [
        h('strong', { text: 'Error loading view: ' }),
        document.createTextNode(err.message)
      ]));
    }
  }

  // =====================================================================
  // VIEWS (ALL 25 LMS MODULES)
  // =====================================================================
  const views = {
    async dashboard(root) {
      document.getElementById('view-title').textContent =
        state.user.role === 'customer' ? 'Customer Dashboard' :
        state.user.role === 'driver' ? 'Driver Dashboard' : 'Admin Dashboard';
      const d = await api('/api/dashboard');
      const k = d.kpis || {};

      if (d.role === 'customer') {
        root.appendChild(h('div', { class: 'kpi-grid' }, [
          kpi('My Shipments', k.total_shipments),
          kpi('Active In Transit', k.active_shipments),
          kpi('Balance Due', money(k.balance_due)),
          kpi('Open Tickets', k.open_tickets)
        ]));
        root.appendChild(h('div', { class: 'card' }, [
          h('div', { class: 'card-head' }, [
            h('h3', { text: 'Recent Shipments' }),
            h('button', { class: 'btn btn-sm btn-primary', onclick: () => go('shipments', 'My Shipments & Book') }, 'Book Shipment')
          ]),
          dataTable(['Tracking ID', 'Origin → Destination', 'Mode', 'Status', 'ETA'],
            (d.recent_shipments || []).map((s) => h('tr', null, [
              h('td', null, h('strong', { text: s.tracking_id })),
              h('td', { text: s.origin + ' → ' + s.destination }),
              h('td', { text: s.mode.toUpperCase() }),
              h('td', null, statusPill(s.status)),
              h('td', { text: s.eta_date || '-' })
            ])))
        ]));
        return;
      }

      if (d.role === 'driver') {
        await renderComplianceBanner(root);
        root.appendChild(h('div', { class: 'kpi-grid' }, [
          kpi('Assigned Trips', k.assigned_trips),
          kpi('Active Trips', k.active_trips)
        ]));
        root.appendChild(h('div', { class: 'card' }, [
          h('div', { class: 'card-head' }, [
            h('h3', { text: 'Assigned Trips' }),
            h('button', { class: 'btn btn-sm btn-primary', onclick: () => go('pod', 'Delivery Proof (OTP/Photo)') }, 'Verify POD')
          ]),
          dataTable(['Trip', 'Shipment', 'Route', 'Unit', 'Status'],
            (d.trips || []).map((t) => h('tr', null, [
              h('td', null, h('strong', { text: t.trip_code })),
              h('td', { text: t.tracking_id || '-' }),
              h('td', { text: (t.origin || '') + ' → ' + (t.destination || '') }),
              h('td', { text: t.unit_code || '-' }),
              h('td', null, statusPill(t.status))
            ])))
        ]));
        return;
      }

      await renderComplianceBanner(root);
      root.appendChild(h('div', { class: 'kpi-grid' }, [
        kpi('Gross Billed (incl. Tax)', money(k.revenue), 'Tax liability: ' + money(k.tax_liability)),
        kpi('Collected Payments', money(k.collected), 'Receivables: ' + money(k.receivables)),
        kpi('Expenses', money(k.expenses), 'Net Cash Margin: ' + money(k.net_margin)),
        kpi('Active Shipments', k.active_shipments + ' / ' + k.total_shipments, k.delivered_shipments + ' delivered'),
        kpi('Fleet Utilization', k.fleet_utilization_pct + '%', 'Units currently on trip'),
        kpi('Action Alerts', (k.new_quotes || 0) + ' quotes', k.low_stock_alerts + ' low-stock · ' + k.open_tickets + ' tickets')
      ]));

      const maxMode = Math.max(1, ...(d.mode_mix || []).map((m) => m.count));
      root.appendChild(h('div', { class: 'two-col' }, [
        h('div', { class: 'card' }, [
          h('div', { class: 'card-head' }, [h('h3', { text: 'Recent Shipments' }), h('button', { class: 'btn btn-sm btn-outline', onclick: () => go('shipments', 'Shipments & Booking') }, 'View All')]),
          dataTable(['Tracking', 'Customer', 'Mode', 'Status'],
            (d.recent_shipments || []).map((s) => h('tr', null, [
              h('td', null, h('strong', { text: s.tracking_id })),
              h('td', { text: s.customer_name || '-' }),
              h('td', { text: s.mode.toUpperCase() }),
              h('td', null, statusPill(s.status))
            ])))
        ]),
        h('div', { class: 'card' }, [
          h('div', { class: 'card-head' }, [h('h3', { text: 'Shipments by Mode' })]),
          ...(d.mode_mix || []).map((m) => h('div', { class: 'bar-row' }, [
            h('strong', { text: m.mode.toUpperCase() }),
            h('div', { class: 'bar-track' }, h('div', { class: 'bar-fill', style: 'width:' + Math.round((m.count / maxMode) * 100) + '%' })),
            h('span', { class: 'num', text: m.count + ' shipments' })
          ]))
        ])
      ]));
    },

    async shipments(root) {
      const [sRes, cRes] = await Promise.all([
        api('/api/shipments'),
        ['admin', 'dispatcher', 'accountant'].includes(state.user.role) ? api('/api/customers') : Promise.resolve({ customers: [] })
      ]);
      const isOps = ['admin', 'dispatcher'].includes(state.user.role);

      if (isOps || state.user.role === 'customer') {
        const form = h('form', { class: 'form-grid' });
        const custSel = h('select', { name: 'customer_id' }, cRes.customers.map((c) => h('option', { value: c.id, text: c.company })));
        const modeSel = h('select', { name: 'mode' }, ['rail', 'ocean', 'air', 'road'].map((m) => h('option', { value: m, text: m.toUpperCase() })));
        const cargoSel = h('select', { name: 'cargo_type' }, ['dry', 'reefer', 'dg', 'priority'].map((m) => h('option', { value: m, text: m.toUpperCase() })));
        const autoInv = h('input', { type: 'checkbox', name: 'auto_invoice', checked: isOps });
        form.appendChild(field('Origin', h('input', { name: 'origin', required: true, placeholder: 'Mumbai (JNPT)' })));
        form.appendChild(field('Destination', h('input', { name: 'destination', required: true, placeholder: 'Rotterdam' })));
        if (isOps) form.appendChild(field('Customer', custSel));
        form.appendChild(field('Mode', modeSel));
        form.appendChild(field('Cargo', cargoSel));
        form.appendChild(field('Weight (t)', h('input', { name: 'weight_tonnes', type: 'number', step: '0.1', value: '12' })));
        form.appendChild(field('ETA Date', h('input', { name: 'eta_date', type: 'date' })));
        if (isOps) form.appendChild(field('Auto-Issue Invoice', autoInv));
        form.appendChild(h('button', { class: 'btn btn-primary', type: 'submit' }, 'Book Shipment'));
        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          const fd = new FormData(form);
          try {
            const res = await api('/api/shipments', {
              method: 'POST',
              body: {
                origin: fd.get('origin'), destination: fd.get('destination'),
                customer_id: fd.get('customer_id'), mode: fd.get('mode'),
                cargo_type: fd.get('cargo_type'), weight_tonnes: Number(fd.get('weight_tonnes')),
                eta_date: fd.get('eta_date'), auto_invoice: form.elements.auto_invoice?.checked || false
              }
            });
            toast('Booked ' + res.tracking_id + (res.invoice_id ? ' + invoice generated' : ''));
            loadView('shipments');
          } catch (err) { toast(err.message, true); }
        });
        root.appendChild(h('div', { class: 'card' }, [h('div', { class: 'card-head' }, h('h3', { text: 'New Shipment Booking' })), form]));
      }

      root.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-head' }, [
          h('h3', { text: 'Shipments & Tracking (' + sRes.shipments.length + ')' }),
          isOps ? h('a', { class: 'btn btn-sm btn-outline', href: '/api/reports/export/shipments' }, 'Export CSV') : null
        ]),
        dataTable(['Tracking ID', 'Route', 'Customer', 'Mode', 'Weight', 'Status', 'Actions'],
          sRes.shipments.map((s) => h('tr', null, [
            h('td', null, h('strong', { text: s.tracking_id })),
            h('td', { text: s.origin + ' → ' + s.destination }),
            h('td', { text: s.customer_name || '-' }),
            h('td', { text: s.mode.toUpperCase() }),
            h('td', { text: s.weight_tonnes + ' t' }),
            h('td', null, statusPill(s.status)),
            h('td', null, h('div', { class: 'row-actions' }, [
              h('a', { class: 'btn btn-sm btn-outline', href: '/api/shipments/' + s.id + '/lr', target: '_blank', rel: 'noopener' }, 'LR/Bilty'),
              h('a', { class: 'btn btn-sm btn-outline', href: '/api/shipments/' + s.id + '/label', target: '_blank', rel: 'noopener' }, 'QR Label'),
              h('button', {
                class: 'btn btn-sm btn-outline',
                onclick: async () => {
                  try {
                    const out = await api('/api/shipments/' + s.id + '/share', { method: 'POST', body: { days: 7 } });
                    try { await navigator.clipboard.writeText(out.url); } catch (_) {}
                    toast('Share link (exp ' + out.expires_at + '): ' + out.path);
                  } catch (err) { toast(err.message, true); }
                }
              }, 'Share'),
              isOps ? h('a', { class: 'btn btn-sm btn-outline', href: '/api/shipments/' + s.id + '/eway' }, 'E-Way') : null,
              isOps ? h('button', {
                class: 'btn btn-sm btn-outline',
                onclick: async () => {
                  const note = prompt('Add tracking milestone for ' + s.tracking_id + ':', 'Cleared intermediate transit hub');
                  if (!note) return;
                  const nextStatus = prompt('Update status (booked/picked_up/in_transit/customs/delivered):', s.status) || s.status;
                  await api('/api/shipments/' + s.id + '/events', { method: 'POST', body: { description: note, status: nextStatus, location: s.destination } });
                  toast('Milestone logged for ' + s.tracking_id);
                  loadView('shipments');
                }
              }, '+ Event') : null
            ]))
          ])))
      ]));
    },

    async quotes(root) {
      const r = await api('/api/quotes');
      root.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-head' }, h('h3', { text: 'Website Quote Requests' })),
        dataTable(['Ref', 'Name / Email', 'Mode', 'Lane', 'Urgent', 'Status', 'Action'],
          r.quotes.map((q) => h('tr', null, [
            h('td', null, h('strong', { text: q.ref_code })),
            h('td', null, [h('div', { text: q.name }), h('small', { style: 'color:#6c6866', text: q.email })]),
            h('td', { text: q.mode.toUpperCase() }),
            h('td', { text: q.lane }),
            h('td', { text: q.urgent ? 'PRIORITY' : '-' }),
            h('td', null, statusPill(q.status)),
            h('td', null, q.status === 'new' && ['admin', 'dispatcher'].includes(state.user.role)
              ? h('button', { class: 'btn btn-sm btn-primary', onclick: async () => {
                const res = await api('/api/quotes/' + q.id + '/convert', { method: 'POST' });
                toast('Converted to shipment ' + res.tracking_id);
                loadView('quotes');
              } }, 'Convert → Shipment') : document.createTextNode('-'))
          ])))
      ]));
    },

    async customers(root) {
      const r = await api('/api/customers');
      const form = h('form', { class: 'form-grid' }, [
        field('Company', h('input', { name: 'company', required: true })),
        field('Contact Name', h('input', { name: 'contact_name', required: true })),
        field('Email', h('input', { name: 'email', type: 'email', required: true })),
        field('Phone', h('input', { name: 'phone' })),
        field('GSTIN / Tax ID', h('input', { name: 'tax_id' })),
        field('State / Region', h('input', { name: 'state', value: 'Maharashtra' })),
        field('Billing Address', h('input', { name: 'billing_address' })),
        h('button', { class: 'btn btn-primary', type: 'submit' }, 'Add Customer')
      ]);
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          await api('/api/customers', { method: 'POST', body: Object.fromEntries(new FormData(form)) });
          toast('Customer created'); loadView('customers');
        } catch (err) { toast(err.message, true); }
      });
      root.appendChild(h('div', { class: 'card' }, [h('div', { class: 'card-head' }, h('h3', { text: 'Add Customer' })), form]));
      root.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-head' }, h('h3', { text: 'Customer Directory' })),
        dataTable(['Company', 'Contact', 'Tax ID / GSTIN', 'State', 'Shipments', 'Balance Due'],
          r.customers.map((c) => h('tr', null, [
            h('td', null, h('strong', { text: c.company })),
            h('td', null, [h('div', { text: c.contact_name }), h('small', { style: 'color:#6c6866', text: c.email })]),
            h('td', { text: c.tax_id || '-' }),
            h('td', { text: c.state }),
            h('td', { class: 'num', text: c.shipment_count }),
            h('td', { class: 'num' }, [
              document.createTextNode(money(c.balance_due)),
              c.credit_limit > 0 && c.balance_due > c.credit_limit ? h('div', { class: 'over-limit', text: 'OVER LIMIT' }) : null
            ])
          ])))
      ]));
    },

    async drivers(root) {
      const [r, vRes] = await Promise.all([api('/api/drivers'), api('/api/vehicles')]);
      const vehSel = h('select', { name: 'vehicle_id' }, [h('option', { value: '', text: 'Unassigned' })].concat(vRes.vehicles.map((v) => h('option', { value: v.id, text: v.unit_code + ' · ' + v.plate_number }))));
      const form = h('form', { class: 'form-grid' }, [
        field('Full Name', h('input', { name: 'name', required: true })),
        field('Phone', h('input', { name: 'phone', required: true })),
        field('License No', h('input', { name: 'license_no', required: true })),
        field('License Expiry', h('input', { name: 'license_expiry', type: 'date' })),
        field('Assigned Vehicle', vehSel),
        h('button', { class: 'btn btn-primary', type: 'submit' }, 'Add Driver')
      ]);
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        try { await api('/api/drivers', { method: 'POST', body: Object.fromEntries(new FormData(form)) }); toast('Driver added'); loadView('drivers'); }
        catch (err) { toast(err.message, true); }
      });
      root.appendChild(h('div', { class: 'card' }, [h('div', { class: 'card-head' }, h('h3', { text: 'Add Driver' })), form]));
      root.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-head' }, h('h3', { text: 'Drivers Roster' })),
        dataTable(['Name', 'Phone', 'License', 'Vehicle', 'Safety', 'Status'],
          r.drivers.map((d) => h('tr', null, [
            h('td', null, h('strong', { text: d.name })),
            h('td', { text: d.phone }),
            h('td', { text: d.license_no + (d.license_expiry ? ' (exp ' + d.license_expiry + ')' : '') }),
            h('td', { text: d.unit_code || '-' }),
            h('td', { class: 'num', text: d.safety_score + '%' }),
            h('td', null, statusPill(d.status))
          ])))
      ]));
    },

    async vehicles(root) {
      const r = await api('/api/vehicles');
      const form = h('form', { class: 'form-grid' }, [
        field('Unit Code', h('input', { name: 'unit_code', required: true, placeholder: 'TR-305' })),
        field('Plate Number', h('input', { name: 'plate_number', required: true })),
        field('Type', h('input', { name: 'vehicle_type', required: true, placeholder: 'Reefer Truck' })),
        field('Mode', h('select', { name: 'mode' }, ['road', 'rail'].map((m) => h('option', { value: m, text: m.toUpperCase() })))),
        field('Capacity (t)', h('input', { name: 'capacity_tonnes', type: 'number', value: '22' })),
        field('Fuel', h('select', { name: 'fuel_type' }, ['diesel', 'electric', 'hybrid', 'lng'].map((m) => h('option', { value: m, text: m.toUpperCase() })))),
        h('button', { class: 'btn btn-primary', type: 'submit' }, 'Add Vehicle')
      ]);
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        try { await api('/api/vehicles', { method: 'POST', body: Object.fromEntries(new FormData(form)) }); toast('Vehicle added'); loadView('vehicles'); }
        catch (err) { toast(err.message, true); }
      });
      root.appendChild(h('div', { class: 'card' }, [h('div', { class: 'card-head' }, h('h3', { text: 'Add Vehicle' })), form]));
      root.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-head' }, h('h3', { text: 'Vehicle Registry' })),
        dataTable(['Unit', 'Plate', 'Type', 'Mode', 'Capacity', 'Odometer', 'Status'],
          r.vehicles.map((v) => h('tr', null, [
            h('td', null, h('strong', { text: v.unit_code })),
            h('td', { text: v.plate_number }),
            h('td', { text: v.vehicle_type }),
            h('td', { text: v.mode.toUpperCase() }),
            h('td', { class: 'num', text: v.capacity_tonnes + ' t' }),
            h('td', { class: 'num', text: Number(v.odometer_km).toLocaleString() + ' km' }),
            h('td', null, statusPill(v.status))
          ])))
      ]));
    },

    async fleet(root) {
      const [vRes, mRes] = await Promise.all([api('/api/vehicles'), api('/api/fleet/maintenance')]);
      const counts = { available: 0, on_trip: 0, maintenance: 0 };
      vRes.vehicles.forEach((v) => { counts[v.status] = (counts[v.status] || 0) + 1; });
      root.appendChild(h('div', { class: 'kpi-grid' }, [
        kpi('Total Units', vRes.vehicles.length),
        kpi('On Trip', counts.on_trip),
        kpi('Available', counts.available),
        kpi('In Maintenance', counts.maintenance)
      ]));
      const form = h('form', { class: 'form-grid' }, [
        field('Vehicle', h('select', { name: 'vehicle_id' }, vRes.vehicles.map((v) => h('option', { value: v.id, text: v.unit_code + ' · ' + v.plate_number })))),
        field('Service Type', h('input', { name: 'service_type', required: true, placeholder: 'Tire Replacement' })),
        field('Date', h('input', { name: 'service_date', type: 'date', required: true, value: new Date().toISOString().slice(0, 10) })),
        field('Cost (USD)', h('input', { name: 'cost', type: 'number', step: '0.01', value: '0' })),
        field('Vendor', h('input', { name: 'vendor_name' })),
        field('Status', h('select', { name: 'status' }, ['scheduled', 'in_progress', 'completed'].map((s) => h('option', { value: s, text: s })))),
        field('Log to Expenses', h('input', { name: 'record_expense', type: 'checkbox', checked: true })),
        h('button', { class: 'btn btn-primary', type: 'submit' }, 'Log Maintenance')
      ]);
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(form);
        try {
          await api('/api/fleet/maintenance', { method: 'POST', body: { vehicle_id: fd.get('vehicle_id'), service_type: fd.get('service_type'), service_date: fd.get('service_date'), cost: Number(fd.get('cost')), vendor_name: fd.get('vendor_name'), status: fd.get('status'), record_expense: form.elements.record_expense.checked } });
          toast('Maintenance log saved'); loadView('fleet');
        } catch (err) { toast(err.message, true); }
      });
      root.appendChild(h('div', { class: 'card' }, [h('div', { class: 'card-head' }, h('h3', { text: 'Log Service / Maintenance' })), form]));
      root.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-head' }, h('h3', { text: 'Maintenance History' })),
        dataTable(['Unit', 'Service', 'Date', 'Vendor', 'Cost', 'Status'],
          mRes.logs.map((l) => h('tr', null, [
            h('td', null, h('strong', { text: l.unit_code })),
            h('td', { text: l.service_type }),
            h('td', { text: l.service_date }),
            h('td', { text: l.vendor_name || '-' }),
            h('td', { class: 'num', text: money(l.cost) }),
            h('td', null, statusPill(l.status))
          ])))
      ]));
    },

    async trips(root) {
      const isOps = ['admin', 'dispatcher'].includes(state.user.role);
      const tRes = await api('/api/trips');
      if (isOps) {
        const [sRes, dRes, vRes, rRes] = await Promise.all([api('/api/shipments'), api('/api/drivers'), api('/api/vehicles'), api('/api/routes')]);
        const form = h('form', { class: 'form-grid' }, [
          field('Shipment', h('select', { name: 'shipment_id' }, sRes.shipments.map((s) => h('option', { value: s.id, text: s.tracking_id + ' (' + s.origin + ' → ' + s.destination + ')' })))),
          field('Driver', h('select', { name: 'driver_id' }, dRes.drivers.map((d) => h('option', { value: d.id, text: d.name })))),
          field('Vehicle', h('select', { name: 'vehicle_id' }, vRes.vehicles.map((v) => h('option', { value: v.id, text: v.unit_code })))),
          field('Route', h('select', { name: 'route_id' }, rRes.routes.map((rt) => h('option', { value: rt.id, text: rt.name })))),
          h('button', { class: 'btn btn-primary', type: 'submit' }, 'Dispatch Trip')
        ]);
        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          try { await api('/api/trips', { method: 'POST', body: Object.fromEntries(new FormData(form)) }); toast('Trip scheduled'); loadView('trips'); }
          catch (err) { toast(err.message, true); }
        });
        root.appendChild(h('div', { class: 'card' }, [h('div', { class: 'card-head' }, h('h3', { text: 'Create & Assign Trip' })), form]));
      }
      root.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-head' }, h('h3', { text: 'Trips & Dispatch' })),
        dataTable(['Trip', 'Shipment', 'Driver', 'Unit', 'Status', 'Actions'],
          tRes.trips.map((t) => h('tr', null, [
            h('td', null, h('strong', { text: t.trip_code })),
            h('td', { text: t.tracking_id || '-' }),
            h('td', { text: t.driver_name || '-' }),
            h('td', { text: t.unit_code || '-' }),
            h('td', null, statusPill(t.status)),
            h('td', null, h('div', { class: 'row-actions' }, [
              t.status === 'scheduled' ? h('button', { class: 'btn btn-sm btn-primary', onclick: async () => { await api('/api/trips/' + t.id, { method: 'PATCH', body: { status: 'in_transit' } }); toast('Trip started'); loadView('trips'); } }, 'Start') : null,
              t.status !== 'completed' ? h('button', { class: 'btn btn-sm btn-dark', onclick: async () => { await api('/api/trips/' + t.id, { method: 'PATCH', body: { status: 'completed' } }); toast('Trip completed'); loadView('trips'); } }, 'Complete') : null
            ]))
          ])))
      ]));
    },

    async routes(root) {
      const r = await api('/api/routes');
      if (['admin', 'dispatcher'].includes(state.user.role)) {
        const form = h('form', { class: 'form-grid' }, [
          field('Route Name', h('input', { name: 'name', required: true })),
          field('Origin', h('input', { name: 'origin', required: true })),
          field('Destination', h('input', { name: 'destination', required: true })),
          field('Mode', h('select', { name: 'mode' }, ['road', 'rail', 'ocean', 'air'].map((m) => h('option', { value: m, text: m.toUpperCase() })))),
          field('Distance (km)', h('input', { name: 'distance_km', type: 'number', value: '500' })),
          field('Est. Hours', h('input', { name: 'est_hours', type: 'number', step: '0.5', value: '8' })),
          h('button', { class: 'btn btn-primary', type: 'submit' }, 'Add Route')
        ]);
        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          try { await api('/api/routes', { method: 'POST', body: Object.fromEntries(new FormData(form)) }); toast('Route saved'); loadView('routes'); }
          catch (err) { toast(err.message, true); }
        });
        root.appendChild(h('div', { class: 'card' }, [h('div', { class: 'card-head' }, h('h3', { text: 'Create Corridor Route' })), form]));
      }
      root.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-head' }, h('h3', { text: 'Active Routes' })),
        dataTable(['Route', 'Origin → Dest', 'Mode', 'Distance', 'Est. Hours', 'Rate / t-km'],
          r.routes.map((rt) => h('tr', null, [
            h('td', null, h('strong', { text: rt.name })),
            h('td', { text: rt.origin + ' → ' + rt.destination }),
            h('td', { text: rt.mode.toUpperCase() }),
            h('td', { class: 'num', text: rt.distance_km + ' km' }),
            h('td', { class: 'num', text: rt.est_hours + ' h' }),
            h('td', { class: 'num', text: '$' + rt.rate_per_tonne_km })
          ])))
      ]));
    },

    async gps(root) {
      const [gRes, tRes] = await Promise.all([api('/api/gps/latest'), api('/api/trips')]);
      const proj = (lon, lat) => [((lon + 180) / 360) * 1000, ((82 - lat) / 142) * 440];
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 1000 440');
      for (let gx = 100; gx < 1000; gx += 100) {
        const ln = document.createElementNS('http://www.w3.org/2000/svg', 'line');
        ln.setAttribute('x1', gx); ln.setAttribute('x2', gx); ln.setAttribute('y1', 0); ln.setAttribute('y2', 440);
        ln.setAttribute('stroke', 'rgba(247,245,239,0.06)');
        svg.appendChild(ln);
      }
      gRes.positions.forEach((pos) => {
        const [x, y] = proj(pos.lon, pos.lat);
        const ring = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        ring.setAttribute('cx', x); ring.setAttribute('cy', y); ring.setAttribute('r', 11);
        ring.setAttribute('fill', 'rgba(201,64,50,0.22)'); ring.setAttribute('stroke', '#f05c4c');
        const dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        dot.setAttribute('cx', x); dot.setAttribute('cy', y); dot.setAttribute('r', 4); dot.setAttribute('fill', '#f7f5ef');
        const tx = document.createElementNS('http://www.w3.org/2000/svg', 'text');
        tx.setAttribute('x', x + 10); tx.setAttribute('y', y + 4); tx.setAttribute('fill', '#f7f5ef');
        tx.setAttribute('font-size', '11'); tx.setAttribute('font-weight', '700');
        tx.textContent = (pos.unit_code || pos.trip_code) + ' · ' + pos.speed_kmh + ' km/h';
        svg.appendChild(ring); svg.appendChild(dot); svg.appendChild(tx);
      });

      const form = h('form', { class: 'form-grid' }, [
        field('Trip', h('select', { name: 'trip_id' }, tRes.trips.map((t) => h('option', { value: t.id, text: t.trip_code + ' (' + (t.unit_code || '-') + ')' })))),
        field('Latitude', h('input', { name: 'lat', type: 'number', step: '0.0001', value: '53.3500', required: true })),
        field('Longitude', h('input', { name: 'lon', type: 'number', step: '0.0001', value: '9.4500', required: true })),
        field('Speed (km/h)', h('input', { name: 'speed_kmh', type: 'number', value: '76' })),
        field('Note', h('input', { name: 'note', value: 'Approaching destination hub' })),
        h('button', { class: 'btn btn-primary', type: 'submit' }, 'Send GPS Ping')
      ]);
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const payload = Object.fromEntries(new FormData(form));
        if (state.simOffline || !navigator.onLine) {
          enqueueOffline('GPS Ping', '/api/gps/ping', payload);
          return;
        }
        try { await api('/api/gps/ping', { method: 'POST', body: payload }); toast('GPS telemetry recorded'); loadView('gps'); }
        catch (err) { toast(err.message, true); }
      });

      root.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-head' }, [h('h3', { text: 'Live Fleet Telemetry Map' })]),
        h('div', { class: 'map-box' }, svg)
      ]));
      root.appendChild(h('div', { class: 'card' }, [h('div', { class: 'card-head' }, h('h3', { text: 'Submit Vehicle / Driver GPS Ping' })), form]));
      root.appendChild(h('div', { class: 'card' }, [
        dataTable(['Trip', 'Unit', 'Driver', 'Coords', 'Speed', 'Last Note', 'Timestamp'],
          gRes.positions.map((p) => h('tr', null, [
            h('td', null, h('strong', { text: p.trip_code })),
            h('td', { text: p.unit_code || '-' }),
            h('td', { text: p.driver_name || '-' }),
            h('td', { text: p.lat.toFixed(3) + ', ' + p.lon.toFixed(3) }),
            h('td', { class: 'num', text: p.speed_kmh + ' km/h' }),
            h('td', { text: p.note }),
            h('td', { text: p.pinged_at })
          ])))
      ]));
    },

    async warehouses(root) {
      const r = await api('/api/warehouses');
      const form = h('form', { class: 'form-grid' }, [
        field('Code', h('input', { name: 'code', required: true, placeholder: 'WH-DEL-04' })),
        field('Name', h('input', { name: 'name', required: true })),
        field('City', h('input', { name: 'city', required: true })),
        field('Country', h('input', { name: 'country', required: true })),
        field('Capacity (pallets)', h('input', { name: 'capacity_pallets', type: 'number', value: '1500' })),
        field('Temp Zones', h('input', { name: 'temp_zones', value: 'Ambient' })),
        h('button', { class: 'btn btn-primary', type: 'submit' }, 'Add Warehouse')
      ]);
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        try { await api('/api/warehouses', { method: 'POST', body: Object.fromEntries(new FormData(form)) }); toast('Warehouse added'); loadView('warehouses'); }
        catch (err) { toast(err.message, true); }
      });
      root.appendChild(h('div', { class: 'card' }, [h('div', { class: 'card-head' }, h('h3', { text: 'Add Warehouse Hub' })), form]));
      root.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-head' }, h('h3', { text: 'Warehouse Network' })),
        dataTable(['Code', 'Name', 'Location', 'Zones', 'Utilization'],
          r.warehouses.map((w) => {
            const pct = w.capacity_pallets ? Math.round((w.used_pallets / w.capacity_pallets) * 100) : 0;
            return h('tr', null, [
              h('td', null, h('strong', { text: w.code })),
              h('td', { text: w.name }),
              h('td', { text: w.city + ', ' + w.country }),
              h('td', { text: w.temp_zones }),
              h('td', { style: 'min-width:160px' }, [
                h('div', { class: 'bar-track' }, h('div', { class: 'bar-fill', style: 'width:' + Math.min(100, pct) + '%' })),
                h('small', { text: w.used_pallets + ' / ' + w.capacity_pallets + ' (' + pct + '%)' })
              ])
            ]);
          }))
      ]));
    },

    async inventory(root) {
      const [iRes, wRes, cRes] = await Promise.all([api('/api/inventory'), api('/api/warehouses'), api('/api/customers')]);
      const form = h('form', { class: 'form-grid' }, [
        field('SKU', h('input', { name: 'sku', required: true })),
        field('Item Name', h('input', { name: 'item_name', required: true })),
        field('Warehouse', h('select', { name: 'warehouse_id' }, wRes.warehouses.map((w) => h('option', { value: w.id, text: w.code + ' · ' + w.city })))),
        field('Customer', h('select', { name: 'customer_id' }, cRes.customers.map((c) => h('option', { value: c.id, text: c.company })))),
        field('Qty', h('input', { name: 'qty', type: 'number', value: '50' })),
        field('Reorder Level', h('input', { name: 'reorder_level', type: 'number', value: '20' })),
        field('Bin', h('input', { name: 'location_bin', placeholder: 'B-02-A' })),
        h('button', { class: 'btn btn-primary', type: 'submit' }, 'Add SKU')
      ]);
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        try { await api('/api/inventory', { method: 'POST', body: Object.fromEntries(new FormData(form)) }); toast('SKU added'); loadView('inventory'); }
        catch (err) { toast(err.message, true); }
      });
      root.appendChild(h('div', { class: 'card' }, [h('div', { class: 'card-head' }, h('h3', { text: 'Add Inventory SKU' })), form]));
      root.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-head' }, h('h3', { text: 'Inventory Stock Ledger' })),
        dataTable(['SKU', 'Item', 'Hub', 'Customer', 'Qty', 'Status', 'Adjust'],
          iRes.inventory.map((it) => h('tr', null, [
            h('td', null, h('strong', { text: it.sku })),
            h('td', { text: it.item_name }),
            h('td', { text: it.warehouse_code || '-' }),
            h('td', { text: it.customer_name || '-' }),
            h('td', { class: 'num', text: it.qty }),
            h('td', null, statusPill(it.qty <= it.reorder_level ? 'warning' : 'approved')),
            h('td', null, h('div', { class: 'row-actions' }, [
              h('button', { class: 'btn btn-sm btn-outline', onclick: async () => { await api('/api/inventory/' + it.id, { method: 'PATCH', body: { delta: 10 } }); loadView('inventory'); } }, '+10'),
              h('button', { class: 'btn btn-sm btn-outline', onclick: async () => { await api('/api/inventory/' + it.id, { method: 'PATCH', body: { delta: -10 } }); loadView('inventory'); } }, '-10')
            ]))
          ])))
      ]));
    },

    async invoices(root) {
      const iRes = await api('/api/invoices');
      const canCreate = ['admin', 'accountant'].includes(state.user.role);
      if (canCreate) {
        const [cRes, sRes] = await Promise.all([api('/api/customers'), api('/api/shipments')]);
        const form = h('form', { class: 'form-grid' }, [
          field('Customer', h('select', { name: 'customer_id' }, cRes.customers.map((c) => h('option', { value: c.id, text: c.company })))),
          field('Shipment (optional)', h('select', { name: 'shipment_id' }, [h('option', { value: '', text: 'None' })].concat(sRes.shipments.map((s) => h('option', { value: s.id, text: s.tracking_id }))))),
          field('Tax Regime', h('select', { name: 'tax_regime' }, [
            h('option', { value: 'GST_INTRA', text: 'GST Intra-State (CGST + SGST)' }),
            h('option', { value: 'GST_INTER', text: 'GST Inter-State (IGST)' }),
            h('option', { value: 'GST_RCM', text: 'GST RCM (5% Reverse Charge)' }),
            h('option', { value: 'VAT', text: 'VAT' }),
            h('option', { value: 'ZERO_RATED', text: 'Export Zero-Rated (0%)' })
          ])),
          field('Tax Rate %', h('input', { name: 'tax_rate', type: 'number', step: '0.5', value: String((state.config && state.config.gstRate) || 18) })),
          field('Line Description', h('input', { name: 'desc', required: true, placeholder: 'Intermodal Freight Charge' })),
          field('SAC Code', h('input', { name: 'sac', value: '996511' })),
          field('Amount', h('input', { name: 'price', type: 'number', step: '0.01', required: true, placeholder: '1850' })),
          field('Discount', h('input', { name: 'discount', type: 'number', step: '0.01', value: '0' })),
          field('Due Date', h('input', { name: 'due_date', type: 'date' })),
          h('button', { class: 'btn btn-primary', type: 'submit' }, 'Issue Tax Invoice')
        ]);
        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          const fd = new FormData(form);
          try {
            const res = await api('/api/invoices', {
              method: 'POST',
              body: {
                customer_id: Number(fd.get('customer_id')),
                shipment_id: fd.get('shipment_id') ? Number(fd.get('shipment_id')) : null,
                tax_regime: fd.get('tax_regime'),
                tax_rate: Number(fd.get('tax_rate')),
                discount: Number(fd.get('discount')),
                due_date: fd.get('due_date'),
                items: [{ description: fd.get('desc'), sac_code: fd.get('sac'), qty: 1, unit_price: Number(fd.get('price')) }]
              }
            });
            toast('Created ' + res.invoice_number + ' (Tax: ' + money(res.totals.tax_total) + ')');
            loadView('invoices');
          } catch (err) { toast(err.message, true); }
        });
        root.appendChild(h('div', { class: 'card' }, [h('div', { class: 'card-head' }, h('h3', { text: 'Create GST / VAT Tax Invoice' })), form]));

        // Consolidated Monthly Billing & Credit/Debit Notes
        const [nRes] = await Promise.all([api('/api/notes')]);
        const consForm = h('form', { class: 'form-grid' }, [
          field('Customer', h('select', { name: 'customer_id' }, cRes.customers.map((c) => h('option', { value: c.id, text: c.company })))),
          field('Tax Regime', h('select', { name: 'tax_regime' }, [
            h('option', { value: 'GST_INTRA', text: 'GST Intra-State (CGST + SGST)' }),
            h('option', { value: 'GST_INTER', text: 'GST Inter-State (IGST)' }),
            h('option', { value: 'GST_RCM', text: 'GST RCM (5%)' }),
            h('option', { value: 'VAT', text: 'VAT' }),
            h('option', { value: 'ZERO_RATED', text: 'Zero-Rated (0%)' })
          ])),
          h('button', { class: 'btn btn-dark', type: 'submit' }, 'Consolidate Invoice')
        ]);
        consForm.addEventListener('submit', async (e) => {
          e.preventDefault();
          try {
            const fd = new FormData(consForm);
            const res = await api('/api/invoices/consolidate', { method: 'POST', body: { customer_id: Number(fd.get('customer_id')), tax_regime: fd.get('tax_regime') } });
            toast('Consolidated ' + res.invoice_number + ' (' + res.shipment_count + ' shipments)');
            loadView('invoices');
          } catch (err) { toast(err.message, true); }
        });

        const noteForm = h('form', { class: 'form-grid' }, [
          field('Invoice', h('select', { name: 'invoice_id' }, iRes.invoices.map((i) => h('option', { value: i.id, text: i.invoice_number + ' · ' + (i.customer_name || '') })))),
          field('Type', h('select', { name: 'note_type' }, [h('option', { value: 'credit', text: 'Credit Note (Reduce Due)' }), h('option', { value: 'debit', text: 'Debit Note (Add Charge)' })])),
          field('Base Amount', h('input', { name: 'amount', type: 'number', step: '0.01', required: true })),
          field('Reason', h('input', { name: 'reason', required: true, placeholder: 'Detention / rebate / adjustment' })),
          h('button', { class: 'btn btn-primary', type: 'submit' }, 'Issue Note')
        ]);
        noteForm.addEventListener('submit', async (e) => {
          e.preventDefault();
          try {
            const fd = new FormData(noteForm);
            const res = await api('/api/notes', { method: 'POST', body: { invoice_id: Number(fd.get('invoice_id')), note_type: fd.get('note_type'), amount: Number(fd.get('amount')), reason: fd.get('reason') } });
            toast('Issued ' + res.note_number + ' (' + money(res.grand_total) + ')');
            loadView('invoices');
          } catch (err) { toast(err.message, true); }
        });

        root.appendChild(h('div', { class: 'two-col' }, [
          h('div', { class: 'card' }, [h('div', { class: 'card-head' }, h('h3', { text: 'Consolidated Monthly Billing' })), consForm]),
          h('div', { class: 'card' }, [
            h('div', { class: 'card-head' }, h('h3', { text: 'Credit & Debit Notes' })),
            noteForm,
            nRes.notes.length ? h('div', { style: 'margin-top:14px' }, dataTable(['Note #', 'Type', 'Invoice', 'Total', ''],
              nRes.notes.map((n) => h('tr', null, [
                h('td', null, h('strong', { text: n.note_number })),
                h('td', null, statusPill(n.note_type === 'credit' ? 'approved' : 'overdue')),
                h('td', { text: n.invoice_number }),
                h('td', { class: 'num', text: money(n.grand_total) }),
                h('td', null, h('a', { class: 'btn btn-sm btn-outline', href: '/api/notes/' + n.id + '/print', target: '_blank', rel: 'noopener' }, 'PDF'))
              ])))) : null
          ])
        ]));
      }

      root.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-head' }, [
          h('h3', { text: 'Invoices & Tax Ledger' }),
          canCreate ? h('a', { class: 'btn btn-sm btn-outline', href: '/api/reports/export/invoices' }, 'Export CSV') : null
        ]),
        dataTable(['Invoice #', 'Customer', 'Tax Regime', 'Subtotal', 'Tax', 'Total', 'Balance', 'Status', 'Actions'],
          iRes.invoices.map((inv) => h('tr', null, [
            h('td', null, h('strong', { text: inv.invoice_number })),
            h('td', { text: inv.customer_name || '-' }),
            h('td', { text: inv.tax_regime + ' (' + inv.tax_rate + '%)' }),
            h('td', { class: 'num', text: money(inv.subtotal) }),
            h('td', { class: 'num', text: money(inv.tax_total) }),
            h('td', { class: 'num', text: money(inv.grand_total) }),
            h('td', { class: 'num', text: money(inv.balance_due) }),
            h('td', null, statusPill(inv.status)),
            h('td', null, h('div', { class: 'row-actions' }, [
              h('a', { class: 'btn btn-sm btn-outline', href: '/api/invoices/' + inv.id + '/print', target: '_blank', rel: 'noopener' }, 'PDF / Print'),
              inv.balance_due > 0 ? h('button', {
                class: 'btn btn-sm btn-primary',
                onclick: async () => {
                  const res = await api('/api/payments/checkout', {
                    method: 'POST',
                    body: { invoice_id: inv.id, amount: inv.balance_due, method: 'card', confirm_sandbox: true }
                  });
                  if (res.settled) { toast('Paid ' + inv.invoice_number + ' via sandbox'); loadView('invoices'); }
                  else toast('Gateway order created: ' + res.order.gatewayOrderId);
                }
              }, 'Pay Now') : null
            ]))
          ])))
      ]));
    },

    async payments(root) {
      const [pRes, iRes] = await Promise.all([api('/api/payments'), api('/api/invoices')]);
      if (['admin', 'accountant'].includes(state.user.role)) {
        const unpaid = iRes.invoices.filter((i) => i.balance_due > 0);
        if (unpaid.length) {
          const form = h('form', { class: 'form-grid' }, [
            field('Invoice', h('select', { name: 'invoice_id' }, unpaid.map((i) => h('option', { value: i.id, text: i.invoice_number + ' (due ' + money(i.balance_due) + ')' })))),
            field('Amount', h('input', { name: 'amount', type: 'number', step: '0.01', required: true })),
            field('Method', h('select', { name: 'method' }, ['bank_transfer', 'upi', 'neft', 'wire', 'card', 'cheque'].map((m) => h('option', { value: m, text: m.toUpperCase() })))),
            field('Reference / UTR', h('input', { name: 'reference', placeholder: 'UTR-2026...' })),
            h('button', { class: 'btn btn-primary', type: 'submit' }, 'Record Manual Payment')
          ]);
          form.addEventListener('submit', async (e) => {
            e.preventDefault();
            try { await api('/api/payments/record', { method: 'POST', body: Object.fromEntries(new FormData(form)) }); toast('Payment recorded'); loadView('payments'); }
            catch (err) { toast(err.message, true); }
          });
          root.appendChild(h('div', { class: 'card' }, [h('div', { class: 'card-head' }, h('h3', { text: 'Log Offline Payment (Bank / UPI / Wire)' })), form]));
        }
      }
      root.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-head' }, [
          h('h3', { text: 'Payment Transactions (Provider: ' + pRes.provider.toUpperCase() + ')' }),
          ['admin', 'accountant'].includes(state.user.role) ? h('a', { class: 'btn btn-sm btn-outline', href: '/api/reports/export/payments' }, 'Export CSV') : null
        ]),
        dataTable(['Invoice', 'Customer', 'Method', 'Provider', 'Reference', 'Amount', 'Date', 'Status'],
          pRes.payments.map((p) => h('tr', null, [
            h('td', null, h('strong', { text: p.invoice_number })),
            h('td', { text: p.customer_name || '-' }),
            h('td', { text: String(p.method).toUpperCase() }),
            h('td', { text: p.provider }),
            h('td', { text: p.reference || p.gateway_order_id || '-' }),
            h('td', { class: 'num', text: money(p.amount) }),
            h('td', { text: p.paid_at }),
            h('td', null, statusPill(p.status))
          ])))
      ]));
    },

    async expenses(root) {
      const [eRes, vRes] = await Promise.all([api('/api/expenses'), api('/api/vendors')]);
      const form = h('form', { class: 'form-grid' }, [
        field('Category', h('select', { name: 'category' }, ['fuel', 'toll', 'maintenance', 'carrier_fee', 'rail_tariff', 'customs', 'warehouse', 'allowance'].map((c) => h('option', { value: c, text: c.toUpperCase() })))),
        field('Description', h('input', { name: 'description', required: true })),
        field('Amount', h('input', { name: 'amount', type: 'number', step: '0.01', required: true })),
        field('Vendor', h('select', { name: 'vendor_id' }, [h('option', { value: '', text: 'None' })].concat(vRes.vendors.map((v) => h('option', { value: v.id, text: v.name }))))),
        field('Date', h('input', { name: 'expense_date', type: 'date', value: new Date().toISOString().slice(0, 10) })),
        h('button', { class: 'btn btn-primary', type: 'submit' }, 'Add Expense')
      ]);
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        try { await api('/api/expenses', { method: 'POST', body: Object.fromEntries(new FormData(form)) }); toast('Expense recorded'); loadView('expenses'); }
        catch (err) { toast(err.message, true); }
      });
      root.appendChild(h('div', { class: 'card' }, [h('div', { class: 'card-head' }, h('h3', { text: 'Log Operating Expense' })), form]));
      root.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-head' }, [h('h3', { text: 'Expense Ledger' }), h('a', { class: 'btn btn-sm btn-outline', href: '/api/reports/export/expenses' }, 'Export CSV')]),
        dataTable(['Date', 'Category', 'Description', 'Vendor', 'Amount', 'Status'],
          eRes.expenses.map((ex) => h('tr', null, [
            h('td', { text: ex.expense_date }),
            h('td', { text: ex.category.toUpperCase() }),
            h('td', { text: ex.description }),
            h('td', { text: ex.vendor_name || '-' }),
            h('td', { class: 'num', text: money(ex.amount) }),
            h('td', null, statusPill(ex.status))
          ])))
      ]));
    },

    async vendors(root) {
      const r = await api('/api/vendors');
      const form = h('form', { class: 'form-grid' }, [
        field('Vendor Name', h('input', { name: 'name', required: true })),
        field('Category', h('select', { name: 'category' }, ['ocean_carrier', 'rail_carrier', 'air_carrier', 'customs_broker', 'fuel_service', 'workshop'].map((c) => h('option', { value: c, text: c.replace(/_/g, ' ').toUpperCase() })))),
        field('Contact', h('input', { name: 'contact_name' })),
        field('Email', h('input', { name: 'email', type: 'email' })),
        field('Tax ID', h('input', { name: 'tax_id' })),
        field('Terms (days)', h('input', { name: 'payment_terms_days', type: 'number', value: '30' })),
        h('button', { class: 'btn btn-primary', type: 'submit' }, 'Add Vendor')
      ]);
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        try { await api('/api/vendors', { method: 'POST', body: Object.fromEntries(new FormData(form)) }); toast('Vendor added'); loadView('vendors'); }
        catch (err) { toast(err.message, true); }
      });
      root.appendChild(h('div', { class: 'card' }, [h('div', { class: 'card-head' }, h('h3', { text: 'Add Vendor' })), form]));
      root.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-head' }, h('h3', { text: 'Vendor Directory' })),
        dataTable(['Vendor', 'Category', 'Contact', 'Tax ID', 'Terms', 'Rating'],
          r.vendors.map((v) => h('tr', null, [
            h('td', null, h('strong', { text: v.name })),
            h('td', { text: v.category.replace(/_/g, ' ') }),
            h('td', { text: v.contact_name + (v.email ? ' · ' + v.email : '') }),
            h('td', { text: v.tax_id || '-' }),
            h('td', { text: v.payment_terms_days + ' days' }),
            h('td', { class: 'num', text: v.rating + ' / 5' })
          ])))
      ]));
    },

    async documents(root) {
      const [dRes, sRes] = await Promise.all([api('/api/documents'), api('/api/shipments')]);
      const fileInput = h('input', { type: 'file', accept: '.pdf,.png,.jpg,.jpeg,.webp,.txt,.csv', required: true });
      const form = h('form', { class: 'form-grid' }, [
        field('Shipment', h('select', { name: 'shipment_id' }, sRes.shipments.map((s) => h('option', { value: s.id, text: s.tracking_id })))),
        field('Document Type', h('select', { name: 'doc_type' }, ['BOL', 'Commercial Invoice', 'Packing List', 'Customs Entry', 'Air Waybill', 'Insurance'].map((t) => h('option', { value: t, text: t })))),
        field('File (max 5 MB)', fileInput),
        h('button', { class: 'btn btn-primary', type: 'submit' }, 'Upload Document')
      ]);
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const file = fileInput.files && fileInput.files[0];
        if (!file) return;
        try {
          const dataUrl = await fileToDataUrl(file);
          await api('/api/documents', { method: 'POST', body: { shipment_id: Number(form.elements.shipment_id.value), doc_type: form.elements.doc_type.value, file_name: file.name, data_url: dataUrl } });
          toast('Uploaded ' + file.name); loadView('documents');
        } catch (err) { toast(err.message, true); }
      });
      root.appendChild(h('div', { class: 'card' }, [h('div', { class: 'card-head' }, h('h3', { text: 'Upload Shipment Document' })), form]));
      root.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-head' }, h('h3', { text: 'Document Vault' })),
        dataTable(['File', 'Type', 'Shipment', 'Size', 'Uploaded', 'Action'],
          dRes.documents.map((d) => h('tr', null, [
            h('td', null, h('strong', { text: d.original_name })),
            h('td', { text: d.doc_type }),
            h('td', { text: d.tracking_id || '-' }),
            h('td', { class: 'num', text: (d.size_bytes / 1024).toFixed(1) + ' KB' }),
            h('td', { text: d.created_at }),
            h('td', null, h('a', { class: 'btn btn-sm btn-outline', href: '/api/documents/' + d.id + '/download' }, 'Download'))
          ])))
      ]));
    },

    async pod(root) {
      const sRes = await api('/api/shipments');
      const shipSel = h('select', { name: 'shipment_id' }, sRes.shipments.map((s) => h('option', { value: s.id, text: s.tracking_id + ' · ' + s.status })));
      const otpInput = h('input', { name: 'otp', placeholder: '6-digit OTP', required: true });
      const recInput = h('input', { name: 'recipient_name', placeholder: 'Consignee Name', required: true });
      const noteInput = h('input', { name: 'note', placeholder: 'Condition / bay notes' });
      const photoInput = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp' });
      const otpInfo = h('p', { style: 'font-size:13px;font-weight:700;color:#c94032;margin:8px 0 0' });

      const genBtn = h('button', {
        type: 'button',
        class: 'btn btn-dark',
        onclick: async () => {
          try {
            const res = await api('/api/shipments/' + shipSel.value + '/pod/otp', { method: 'POST' });
            otpInfo.textContent = res.dev_otp ? ('DEV OTP: ' + res.dev_otp + ' (configure SMS_WEBHOOK_URL for live SMS)') : 'OTP sent via SMS hook.';
            if (res.dev_otp) otpInput.value = res.dev_otp;
            toast('OTP issued');
          } catch (err) { toast(err.message, true); }
        }
      }, '1. Generate OTP');

      const form = h('form', { class: 'form-grid' }, [
        field('Shipment', shipSel),
        field('OTP Code', otpInput),
        field('Recipient Name', recInput),
        field('Delivery Note', noteInput),
        field('POD Photo (optional)', photoInput),
        genBtn,
        h('button', { class: 'btn btn-primary', type: 'submit' }, '2. Verify & Deliver')
      ]);
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          let photoDataUrl = '', photoName = '';
          const f = photoInput.files && photoInput.files[0];
          if (f) { photoDataUrl = await fileToDataUrl(f); photoName = f.name; }
          const body = { otp: otpInput.value, recipient_name: recInput.value, note: noteInput.value, photo_data_url: photoDataUrl || undefined, photo_name: photoName || undefined };
          if (state.simOffline || !navigator.onLine) {
            enqueueOffline('POD Verify', '/api/shipments/' + shipSel.value + '/pod/verify', body);
            return;
          }
          await api('/api/shipments/' + shipSel.value + '/pod/verify', { method: 'POST', body });
          toast('POD verified — shipment marked delivered!');
          loadView('pod');
        } catch (err) { toast(err.message, true); }
      });

      root.appendChild(h('div', { class: 'card' }, [h('div', { class: 'card-head' }, h('h3', { text: 'Delivery Proof — OTP & Photo Capture' })), form, otpInfo]));
      root.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-head' }, h('h3', { text: 'POD Status Ledger' })),
        dataTable(['Shipment', 'Status', 'OTP Verified', 'Recipient', 'Photo', 'Verified At'],
          sRes.shipments.map((s) => h('tr', null, [
            h('td', null, h('strong', { text: s.tracking_id })),
            h('td', null, statusPill(s.status)),
            h('td', { text: s.pod?.otp_verified ? 'YES' : 'Pending' }),
            h('td', { text: s.pod?.recipient_name || '-' }),
            h('td', null, s.pod?.has_photo ? h('a', { class: 'btn btn-sm btn-outline', href: '/api/shipments/' + s.id + '/pod/photo', target: '_blank' }, 'View') : document.createTextNode('-')),
            h('td', { text: s.pod?.verified_at || '-' })
          ])))
      ]));
    },

    async tickets(root) {
      const [tRes, sRes] = await Promise.all([api('/api/tickets'), api('/api/shipments')]);
      const form = h('form', { class: 'form-grid' }, [
        field('Subject', h('input', { name: 'subject', required: true })),
        field('Shipment', h('select', { name: 'shipment_id' }, [h('option', { value: '', text: 'General' })].concat(sRes.shipments.map((s) => h('option', { value: s.id, text: s.tracking_id }))))),
        field('Priority', h('select', { name: 'priority' }, ['low', 'medium', 'high', 'urgent'].map((p) => h('option', { value: p, text: p.toUpperCase() })))),
        field('Message', h('textarea', { name: 'message', required: true, placeholder: 'Describe the issue or request...' })),
        h('button', { class: 'btn btn-primary', type: 'submit' }, 'Open Ticket')
      ]);
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        try { await api('/api/tickets', { method: 'POST', body: Object.fromEntries(new FormData(form)) }); toast('Ticket opened'); loadView('tickets'); }
        catch (err) { toast(err.message, true); }
      });
      root.appendChild(h('div', { class: 'card' }, [h('div', { class: 'card-head' }, h('h3', { text: 'New Support Ticket / Complaint' })), form]));

      tRes.tickets.forEach((tk) => {
        const replyInput = h('input', { placeholder: 'Write reply...', style: 'flex:1;padding:8px 10px;border:1px solid rgba(20,21,22,0.18)' });
        const replyForm = h('form', { style: 'display:flex;gap:8px;margin-top:10px' }, [
          replyInput,
          h('button', { class: 'btn btn-sm btn-dark', type: 'submit' }, 'Reply')
        ]);
        replyForm.addEventListener('submit', async (e) => {
          e.preventDefault();
          if (!replyInput.value.trim()) return;
          await api('/api/tickets/' + tk.id + '/messages', { method: 'POST', body: { message: replyInput.value.trim() } });
          toast('Reply posted'); loadView('tickets');
        });
        root.appendChild(h('div', { class: 'card' }, [
          h('div', { class: 'card-head' }, [
            h('h3', { text: tk.ticket_code + ' · ' + tk.subject }),
            h('div', { class: 'row-actions' }, [statusPill(tk.priority), statusPill(tk.status)])
          ]),
          h('div', { class: 'msg-list' }, tk.messages.map((m) => h('div', { class: 'msg' + (m.sender_role !== 'customer' ? ' staff' : '') }, [
            h('div', { class: 'msg-meta', text: m.sender_name + ' (' + m.sender_role + ') · ' + m.created_at }),
            h('div', { text: m.message })
          ]))),
          replyForm
        ]));
      });
    },

    async notifications(root) {
      const r = await api('/api/notifications');
      root.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-head' }, [
          h('h3', { text: 'Notifications (' + r.unread + ' unread)' }),
          h('button', { class: 'btn btn-sm btn-outline', onclick: async () => { await api('/api/notifications/read-all', { method: 'POST' }); toast('All marked read'); loadView('notifications'); } }, 'Mark All Read')
        ]),
        dataTable(['Level', 'Title', 'Details', 'Time', 'State'],
          r.notifications.map((n) => h('tr', null, [
            h('td', null, statusPill(n.level)),
            h('td', null, h('strong', { text: n.title })),
            h('td', { text: n.body }),
            h('td', { text: n.created_at }),
            h('td', { text: n.is_read ? 'Read' : 'Unread' })
          ])))
      ]));
    },

    async reports(root) {
      const r = await api('/api/reports/summary');
      root.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-head' }, [
          h('h3', { text: 'Export CSV Ledgers' }),
          h('div', { class: 'row-actions' }, [
            h('a', { class: 'btn btn-sm btn-dark', href: '/api/reports/export/shipments' }, 'Shipments CSV'),
            h('a', { class: 'btn btn-sm btn-dark', href: '/api/reports/export/invoices' }, 'Invoices / GST CSV'),
            h('a', { class: 'btn btn-sm btn-dark', href: '/api/reports/export/payments' }, 'Payments CSV'),
            h('a', { class: 'btn btn-sm btn-dark', href: '/api/reports/export/expenses' }, 'Expenses CSV')
          ])
        ])
      ]));
      root.appendChild(h('div', { class: 'two-col' }, [
        h('div', { class: 'card' }, [
          h('div', { class: 'card-head' }, h('h3', { text: 'Tax Liability by Regime (GST / VAT)' })),
          dataTable(['Regime', 'Inv', 'Taxable', 'CGST', 'SGST', 'IGST/VAT', 'Total Tax'],
            r.tax_breakdown.map((t) => h('tr', null, [
              h('td', null, h('strong', { text: t.tax_regime })),
              h('td', { class: 'num', text: t.invoices }),
              h('td', { class: 'num', text: money(t.taxable) }),
              h('td', { class: 'num', text: money(t.cgst) }),
              h('td', { class: 'num', text: money(t.sgst) }),
              h('td', { class: 'num', text: money(t.igst + t.vat) }),
              h('td', { class: 'num', text: money(t.total_tax) })
            ])))
        ]),
        h('div', { class: 'card' }, [
          h('div', { class: 'card-head' }, h('h3', { text: 'Expenses by Category' })),
          dataTable(['Category', 'Total Spend'],
            r.expenses_by_category.map((e) => h('tr', null, [
              h('td', { text: e.category.toUpperCase() }),
              h('td', { class: 'num', text: money(e.total) })
            ])))
        ])
      ]));
      root.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-head' }, h('h3', { text: 'Mode Volume & CO₂e Report' })),
        dataTable(['Mode', 'Shipments', 'Quoted Value', 'Est. CO₂e (kg)'],
          r.by_mode.map((m) => h('tr', null, [
            h('td', null, h('strong', { text: m.mode.toUpperCase() })),
            h('td', { class: 'num', text: m.shipments }),
            h('td', { class: 'num', text: money(m.value) }),
            h('td', { class: 'num', text: Number(m.co2_kg).toLocaleString() })
          ])))
      ]));
    },

    async users(root) {
      const r = await api('/api/users');
      const form = h('form', { class: 'form-grid' }, [
        field('Full Name', h('input', { name: 'name', required: true })),
        field('Email', h('input', { name: 'email', type: 'email', required: true })),
        field('Role', h('select', { name: 'role' }, ['admin', 'dispatcher', 'accountant', 'customer', 'driver'].map((rl) => h('option', { value: rl, text: rl.toUpperCase() })))),
        field('Temp Password', h('input', { name: 'password', type: 'password', required: true, minlength: '8' })),
        h('button', { class: 'btn btn-primary', type: 'submit' }, 'Create User')
      ]);
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        try { await api('/api/users', { method: 'POST', body: Object.fromEntries(new FormData(form)) }); toast('User created'); loadView('users'); }
        catch (err) { toast(err.message, true); }
      });
      root.appendChild(h('div', { class: 'card' }, [h('div', { class: 'card-head' }, h('h3', { text: 'Create User & Assign Role' })), form]));
      root.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-head' }, h('h3', { text: 'System Users & RBAC' })),
        dataTable(['Name', 'Email', 'Role', 'Status', 'Actions'],
          r.users.map((u) => h('tr', null, [
            h('td', null, h('strong', { text: u.name })),
            h('td', { text: u.email }),
            h('td', null, statusPill(u.role)),
            h('td', null, statusPill(u.active ? 'approved' : 'cancelled')),
            h('td', null, u.id !== state.user.id ? h('button', {
              class: 'btn btn-sm btn-outline',
              onclick: async () => { await api('/api/users/' + u.id, { method: 'PATCH', body: { active: !u.active } }); toast('Updated user status'); loadView('users'); }
            }, u.active ? 'Disable' : 'Enable') : document.createTextNode('You'))
          ])))
      ]));
    },

    async 'ai-route'(root) {
      const hRes = await api('/api/public/hubs');
      const hubKeys = Object.keys(hRes.hubs);
      const originSel = h('select', { name: 'origin' }, hubKeys.map((k) => h('option', { value: k, text: hRes.hubs[k].name })));
      originSel.value = 'mumbai';
      const stopsSel = h('input', { name: 'stops', value: 'dubai, hamburg, rotterdam, singapore', required: true });
      const modeSel = h('select', { name: 'mode' }, ['road', 'rail', 'ocean', 'air'].map((m) => h('option', { value: m, text: m.toUpperCase() })));
      modeSel.value = 'ocean';
      const goalSel = h('select', { name: 'goal' }, [
        h('option', { value: 'balanced', text: 'Balanced (Distance + Time + CO₂)' }),
        h('option', { value: 'fastest', text: 'Fastest Transit' }),
        h('option', { value: 'cheapest', text: 'Lowest Cost' }),
        h('option', { value: 'greenest', text: 'Lowest CO₂e' })
      ]);
      const wtInput = h('input', { name: 'weight', type: 'number', value: '18', step: '0.5' });
      const outBox = h('div');

      const form = h('form', { class: 'form-grid' }, [
        field('Origin Hub', originSel),
        field('Stops (comma-separated hub keys)', stopsSel),
        field('Mode', modeSel),
        field('Objective', goalSel),
        field('Weight (t)', wtInput),
        h('button', { class: 'btn btn-primary', type: 'submit' }, 'Optimize Route')
      ]);

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          const res = await api('/api/ai/optimize-route', {
            method: 'POST',
            body: {
              origin: originSel.value,
              stops: stopsSel.value.split(',').map((s) => s.trim()).filter(Boolean),
              mode: modeSel.value,
              goal: goalSel.value,
              weight_tonnes: Number(wtInput.value)
            }
          });
          outBox.innerHTML = '';
          outBox.appendChild(h('div', { class: 'kpi-grid' }, [
            kpi('Distance Saved', res.savings.distance_km.toLocaleString() + ' km', res.savings.distance_pct + '% shorter'),
            kpi('Time Saved', res.savings.hours + ' hrs', 'Optimized: ' + res.optimized.hours + ' hrs'),
            kpi('Est. Cost Saved', money(res.savings.estimated_cost), 'Optimized: ' + money(res.optimized.estimated_cost)),
            kpi('CO₂e Reduced', res.savings.co2_kg.toLocaleString() + ' kg', 'Engine: ' + res.engine)
          ]));
          outBox.appendChild(h('div', { class: 'card' }, [
            h('div', { class: 'card-head' }, [
              h('h3', { text: 'Before vs After Route Overlay' }),
              h('div', { class: 'route-svg-legend' }, [
                h('span', { style: 'color:#9e9995', text: '--- Baseline' }),
                h('span', { style: 'color:#f05c4c', text: '— Optimized 2-opt' })
              ])
            ]),
            h('div', { class: 'map-box' }, buildRouteCompareSvg(res.baseline_sequence, res.optimized_sequence))
          ]));
          outBox.appendChild(h('div', { class: 'card' }, [
            h('div', { class: 'card-head' }, h('h3', { text: 'Advisor Output' })),
            h('p', { style: 'margin:0 0 12px;font-size:14px;line-height:1.5', text: res.advisory }),
            h('div', { style: 'font-size:12px;color:#6c6866;margin-bottom:6px', text: 'Baseline order: ' + res.baseline_sequence.map((n) => n.name).join(' → ') }),
            h('div', { style: 'font-size:13px;font-weight:700;margin-bottom:14px', text: 'Optimized order: ' + res.optimized_sequence.map((n) => n.name).join(' → ') }),
            dataTable(['From', 'To', 'Distance', 'Hours', 'CO₂e'],
              res.optimized.legs.map((l) => h('tr', null, [
                h('td', { text: l.from }), h('td', { text: l.to }),
                h('td', { class: 'num', text: l.distance_km + ' km' }),
                h('td', { class: 'num', text: l.hours + ' h' }),
                h('td', { class: 'num', text: l.co2_kg + ' kg' })
              ])))
          ]));
          toast('Route optimized via ' + res.engine);
        } catch (err) { toast(err.message, true); }
      });

      root.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-head' }, h('h3', { text: 'AI Route Optimization (Haversine + Nearest-Neighbor + 2-opt)' })),
        h('p', { style: 'font-size:12px;color:#6c6866;margin:0 0 14px', text: 'Available hubs: ' + hubKeys.join(', ') }),
        form
      ]));
      root.appendChild(outBox);
    },

    // -------------------------------------------------------------------
    // NEW MODULE A: 3D CONTAINER / CBM LOAD CALCULATOR
    // -------------------------------------------------------------------
    async cbm(root) {
      const CONTAINERS = [
        { key: '20ft', name: "20' Standard", L: 589, W: 235, H: 239, maxKg: 21700, cbm: 33.2 },
        { key: '40ft', name: "40' Standard", L: 1203, W: 235, H: 239, maxKg: 26700, cbm: 67.7 },
        { key: '40hc', name: "40' High Cube", L: 1203, W: 235, H: 269, maxKg: 26500, cbm: 76.3 }
      ];
      let items = [
        { name: 'EUR Pallets (Machinery)', L: 120, W: 80, H: 110, kg: 340, qty: 14 },
        { name: 'Valve Cartons', L: 60, W: 40, H: 45, kg: 24, qty: 48 }
      ];
      let yawDeg = 32;
      const bodyWrap = h('div');

      function drawIsoContainer(cont, totalCbm, utilPct, yaw) {
        const rad = (yaw * Math.PI) / 180;
        const proj = (x, y, z) => {
          const rx = x * Math.cos(rad) - y * Math.sin(rad);
          const ry = x * Math.sin(rad) + y * Math.cos(rad);
          return [280 + (rx - ry) * 0.25, 225 + (rx + ry) * 0.11 - z * 0.42];
        };
        const scaleX = 480 / cont.L;
        const L = cont.L * scaleX, W = cont.W * scaleX * 1.4, H = cont.H * scaleX * 1.1;
        const c = [
          proj(-L/2,-W/2,0), proj(L/2,-W/2,0), proj(L/2,W/2,0), proj(-L/2,W/2,0),
          proj(-L/2,-W/2,H), proj(L/2,-W/2,H), proj(L/2,W/2,H), proj(-L/2,W/2,H)
        ];
        const fH = Math.min(1, utilPct / 100) * H;
        const f = [
          proj(-L/2,-W/2,0), proj(L/2,-W/2,0), proj(L/2,W/2,0), proj(-L/2,W/2,0),
          proj(-L/2,-W/2,fH), proj(L/2,-W/2,fH), proj(L/2,W/2,fH), proj(-L/2,W/2,fH)
        ];
        const pts = (arr) => arr.map((p) => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' ');
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 560 300');
        const addPoly = (arr, fill, stroke, op) => {
          const pl = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
          pl.setAttribute('points', pts(arr)); pl.setAttribute('fill', fill);
          if (stroke) { pl.setAttribute('stroke', stroke); pl.setAttribute('stroke-width', '1.2'); }
          if (op) pl.setAttribute('opacity', String(op));
          svg.appendChild(pl);
        };
        if (fH > 1) {
          addPoly([f[0], f[1], f[5], f[4]], '#a83327', '#f7f5ef', 0.85);
          addPoly([f[1], f[2], f[6], f[5]], '#c94032', '#f7f5ef', 0.9);
          addPoly([f[4], f[5], f[6], f[7]], '#f05c4c', '#f7f5ef', 0.92);
        }
        // Container wireframe
        const edges = [[0,1],[1,2],[2,3],[3,0],[4,5],[5,6],[6,7],[7,4],[0,4],[1,5],[2,6],[3,7]];
        edges.forEach(([a, b]) => {
          const ln = document.createElementNS('http://www.w3.org/2000/svg', 'line');
          ln.setAttribute('x1', c[a][0]); ln.setAttribute('y1', c[a][1]);
          ln.setAttribute('x2', c[b][0]); ln.setAttribute('y2', c[b][1]);
          ln.setAttribute('stroke', 'rgba(247,245,239,0.55)'); ln.setAttribute('stroke-width', '1.4');
          svg.appendChild(ln);
        });
        return svg;
      }

      function renderCbm() {
        bodyWrap.innerHTML = '';
        let totalCbm = 0, totalKg = 0;
        items.forEach((it) => {
          totalCbm += (it.L * it.W * it.H / 1e6) * it.qty;
          totalKg += it.kg * it.qty;
        });
        const volAirKg = totalCbm * 167;
        const fit = CONTAINERS.find((c) => totalCbm <= c.cbm && totalKg <= c.maxKg) || CONTAINERS[2];
        const countNeeded = Math.max(1, Math.ceil(Math.max(totalCbm / fit.cbm, totalKg / fit.maxKg)));
        const volPct = Math.round((totalCbm / (fit.cbm * countNeeded)) * 100);
        const wtPct = Math.round((totalKg / (fit.maxKg * countNeeded)) * 100);

        bodyWrap.appendChild(h('div', { class: 'kpi-grid' }, [
          kpi('Total Volume', totalCbm.toFixed(2) + ' m³', 'Air vol weight: ' + Math.round(volAirKg).toLocaleString() + ' kg'),
          kpi('Gross Weight', (totalKg / 1000).toFixed(2) + ' MT', Math.round(totalKg).toLocaleString() + ' kg total'),
          kpi('Recommended', countNeeded + ' × ' + fit.name, 'Chargeable: ' + Math.round(Math.max(totalKg, volAirKg)).toLocaleString() + ' kg'),
          kpi('Utilization', volPct + '% vol', wtPct + '% payload')
        ]));

        const rotSlider = h('input', { type: 'range', min: '-45', max: '45', value: String(yawDeg) });
        const svgWrap = h('div', null, drawIsoContainer(fit, totalCbm, volPct, yawDeg));
        rotSlider.addEventListener('input', () => {
          yawDeg = Number(rotSlider.value);
          svgWrap.innerHTML = '';
          svgWrap.appendChild(drawIsoContainer(fit, totalCbm, volPct, yawDeg));
        });

        const addForm = h('form', { class: 'form-grid' }, [
          field('Cargo Name', h('input', { name: 'name', required: true, placeholder: 'Carton Box' })),
          field('L (cm)', h('input', { name: 'L', type: 'number', value: '60', required: true })),
          field('W (cm)', h('input', { name: 'W', type: 'number', value: '40', required: true })),
          field('H (cm)', h('input', { name: 'H', type: 'number', value: '40', required: true })),
          field('Weight (kg)', h('input', { name: 'kg', type: 'number', value: '20', required: true })),
          field('Qty', h('input', { name: 'qty', type: 'number', value: '10', required: true })),
          h('button', { class: 'btn btn-primary', type: 'submit' }, '+ Add Cargo')
        ]);
        addForm.addEventListener('submit', (e) => {
          e.preventDefault();
          const fd = new FormData(addForm);
          items.push({ name: fd.get('name'), L: Number(fd.get('L')), W: Number(fd.get('W')), H: Number(fd.get('H')), kg: Number(fd.get('kg')), qty: Math.max(1, Number(fd.get('qty'))) });
          renderCbm();
        });

        bodyWrap.appendChild(h('div', { class: 'two-col' }, [
          h('div', { class: 'card' }, [
            h('div', { class: 'card-head' }, h('h3', { text: '3D Isometric Fill Preview · ' + countNeeded + '× ' + fit.name })),
            h('div', { class: 'cbm-box' }, [
              svgWrap,
              h('div', { class: 'cbm-ctrl' }, [h('span', { text: 'Rotate View' }), rotSlider])
            ])
          ]),
          h('div', { class: 'card' }, [
            h('div', { class: 'card-head' }, h('h3', { text: 'Cargo Lines' })),
            dataTable(['Item', 'Dim (cm)', 'Qty', 'CBM', ''],
              items.map((it, idx) => h('tr', null, [
                h('td', null, h('strong', { text: it.name })),
                h('td', { text: it.L + '×' + it.W + '×' + it.H }),
                h('td', { class: 'num', text: it.qty }),
                h('td', { class: 'num', text: ((it.L * it.W * it.H / 1e6) * it.qty).toFixed(2) }),
                h('td', null, h('button', { class: 'btn btn-sm btn-outline', onclick: () => { items.splice(idx, 1); renderCbm(); } }, '×'))
              ]))),
            h('div', { style: 'margin-top:16px' }, addForm)
          ])
        ]));
      }
      renderCbm();
      root.appendChild(bodyWrap);
    },

    // -------------------------------------------------------------------
    // NEW MODULE B: AR AGING REPORT & CREDIT LIMIT GATE
    // -------------------------------------------------------------------
    async aging(root) {
      const r = await api('/api/reports/aging');
      root.appendChild(h('div', { class: 'kpi-grid' }, [
        kpi('Total Unpaid AR', money(r.totals.total)),
        kpi('0–30 Days', money(r.totals.b0_30)),
        kpi('31–60 Days', money(r.totals.b31_60)),
        kpi('61–90 Days', money(r.totals.b61_90)),
        kpi('90+ Days Overdue', money(r.totals.b90_plus))
      ]));
      root.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-head' }, h('h3', { text: 'Customer Aging & Credit-Limit Gate' })),
        dataTable(['Customer', 'Credit Limit', '0–30d', '31–60d', '61–90d', '90+d', 'Total Due', 'Status'],
          r.customers.map((c) => h('tr', null, [
            h('td', null, h('strong', { text: c.company })),
            h('td', { class: 'num', text: money(c.credit_limit) }),
            h('td', { class: 'num', text: money(c.b0_30) }),
            h('td', { class: 'num', text: money(c.b31_60) }),
            h('td', { class: 'num', text: money(c.b61_90) }),
            h('td', { class: 'num', text: money(c.b90_plus) }),
            h('td', { class: 'num', text: money(c.total) }),
            h('td', null, c.over_limit ? statusPill('overdue') : statusPill('approved'))
          ])))
      ]));
    },

    // -------------------------------------------------------------------
    // NEW MODULE C: DRIVER PAYOUTS & ADVANCES
    // -------------------------------------------------------------------
    async payouts(root) {
      const pRes = await api('/api/payouts');
      const isFinance = ['admin', 'accountant'].includes(state.user.role);
      if (isFinance || state.user.role === 'dispatcher') {
        const [dRes, tRes] = await Promise.all([api('/api/drivers'), api('/api/trips')]);
        const form = h('form', { class: 'form-grid' }, [
          field('Driver', h('select', { name: 'driver_id' }, dRes.drivers.map((d) => h('option', { value: d.id, text: d.name })))),
          field('Trip (optional)', h('select', { name: 'trip_id' }, [h('option', { value: '', text: 'None' })].concat(tRes.trips.map((t) => h('option', { value: t.id, text: t.trip_code }))))),
          field('Type', h('select', { name: 'payout_type' }, ['diesel_allowance', 'advance', 'trip_settlement', 'bonus'].map((t) => h('option', { value: t, text: t.replace(/_/g, ' ').toUpperCase() })))),
          field('Amount (USD)', h('input', { name: 'amount', type: 'number', step: '0.01', required: true })),
          field('Notes', h('input', { name: 'notes' })),
          h('button', { class: 'btn btn-primary', type: 'submit' }, 'Create Payout')
        ]);
        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          try { await api('/api/payouts', { method: 'POST', body: Object.fromEntries(new FormData(form)) }); toast('Payout queued'); loadView('payouts'); }
          catch (err) { toast(err.message, true); }
        });
        root.appendChild(h('div', { class: 'card' }, [h('div', { class: 'card-head' }, h('h3', { text: 'Issue Driver Advance / Trip Payout' })), form]));
      }
      root.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-head' }, h('h3', { text: 'Driver Payout Ledger' })),
        dataTable(['Driver', 'Trip', 'Type', 'Amount', 'Ref', 'Status', 'Action'],
          pRes.payouts.map((p) => h('tr', null, [
            h('td', null, h('strong', { text: p.driver_name })),
            h('td', { text: p.trip_code || '-' }),
            h('td', { text: String(p.payout_type).replace(/_/g, ' ') }),
            h('td', { class: 'num', text: money(p.amount) }),
            h('td', { text: p.reference || '-' }),
            h('td', null, statusPill(p.status)),
            h('td', null, p.status !== 'paid' && isFinance ? h('button', {
              class: 'btn btn-sm btn-primary',
              onclick: async () => { await api('/api/payouts/' + p.id, { method: 'PATCH', body: { status: 'paid' } }); toast('Marked paid & logged to Expenses'); loadView('payouts'); }
            }, 'Mark Paid') : document.createTextNode(p.paid_at || '-'))
          ])))
      ]));
    },

    // -------------------------------------------------------------------
    // NEW MODULE D: IMMUTABLE AUDIT LOG (Admin only)
    // -------------------------------------------------------------------
    async audit(root) {
      const qInput = h('input', { placeholder: 'Search user, action, entity, ID...', style: 'padding:8px 10px;border:1px solid rgba(20,21,22,0.18);min-width:260px' });
      const tableWrap = h('div');
      async function loadLogs() {
        const r = await api('/api/audit' + (qInput.value.trim() ? '?q=' + encodeURIComponent(qInput.value.trim()) : ''));
        tableWrap.innerHTML = '';
        tableWrap.appendChild(dataTable(['Time', 'User', 'Role', 'Action', 'Entity', 'Details', 'IP'],
          r.logs.map((l) => h('tr', null, [
            h('td', { text: l.created_at }),
            h('td', null, h('strong', { text: l.user_name })),
            h('td', null, statusPill(l.user_role)),
            h('td', null, statusPill(l.action)),
            h('td', { text: l.entity + (l.entity_id ? ' #' + l.entity_id : '') }),
            h('td', { text: l.details }),
            h('td', { text: l.ip_address || '-' })
          ]))));
      }
      const searchForm = h('form', { style: 'display:flex;gap:8px' }, [qInput, h('button', { class: 'btn btn-sm btn-dark', type: 'submit' }, 'Filter')]);
      searchForm.addEventListener('submit', (e) => { e.preventDefault(); loadLogs(); });
      root.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-head' }, [h('h3', { text: 'Immutable Security & Activity Audit Log' }), searchForm]),
        tableWrap
      ]));
      await loadLogs();
    },

    // -------------------------------------------------------------------
    // NEW MODULE E: CAMERA QR SCANNER (with manual paste fallback)
    // -------------------------------------------------------------------
    async scan(root) {
      const video = h('video', { class: 'qr-video hidden', autoplay: true, muted: true, playsinline: true });
      const status = h('p', { style: 'font-size:13px;color:#6c6866;margin:0 0 12px', text: 'Use camera to scan an IRONLINE QR Label, or paste a Tracking ID / QR URL below.' });
      const input = h('input', { placeholder: 'e.g. IL-8841-SEA or /api/public/track/IL-8841-SEA', style: 'padding:9px 12px;border:1px solid var(--line);min-width:260px;flex:1' });
      const resultBox = h('div');
      let stream = null;
      let timer = 0;

      async function lookupPayload(raw) {
        const m = String(raw || '').match(/IL-\d{4}-[A-Z]+/i);
        const code = m ? m[0].toUpperCase() : String(raw || '').trim().toUpperCase();
        if (!code) return;
        try {
          const res = await fetch('/api/public/track/' + encodeURIComponent(code));
          const json = await res.json();
          if (!res.ok) throw new Error(json.error || 'Shipment not found');
          const s = json.shipment;
          resultBox.innerHTML = '';
          resultBox.appendChild(h('div', { class: 'card', style: 'border-left:4px solid #c94032' }, [
            h('div', { class: 'card-head' }, [h('h3', { text: s.tracking_id + ' · ' + s.origin + ' → ' + s.destination }), statusPill(s.status)]),
            h('div', { class: 'row-actions' }, [
              h('a', { class: 'btn btn-sm btn-outline', href: '/api/shipments/' + s.id + '/lr', target: '_blank' }, 'LR/Bilty'),
              h('a', { class: 'btn btn-sm btn-outline', href: '/api/shipments/' + s.id + '/label', target: '_blank' }, 'QR Label'),
              h('button', { class: 'btn btn-sm btn-primary', onclick: () => go('pod', tr('Delivery Proof (OTP/Photo)')) }, 'Open POD')
            ])
          ]));
          toast('Scanned ' + s.tracking_id);
        } catch (err) {
          resultBox.innerHTML = '';
          resultBox.appendChild(h('p', { style: 'color:#c94032;font-weight:700', text: err.message }));
        }
      }

      const startBtn = h('button', {
        class: 'btn btn-primary',
        type: 'button',
        onclick: async () => {
          if (!navigator.mediaDevices?.getUserMedia || !('BarcodeDetector' in window)) {
            status.textContent = 'Camera BarcodeDetector is unavailable in this browser — use the Tracking ID box below.';
            return;
          }
          try {
            stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
            video.srcObject = stream;
            video.classList.remove('hidden');
            const detector = new BarcodeDetector({ formats: ['qr_code'] });
            status.textContent = 'Camera active — point at an IRONLINE QR shipping label.';
            timer = setInterval(async () => {
              try {
                const codes = await detector.detect(video);
                if (codes && codes.length) {
                  clearInterval(timer);
                  stream.getTracks().forEach((t) => t.stop());
                  video.classList.add('hidden');
                  input.value = codes[0].rawValue;
                  lookupPayload(codes[0].rawValue);
                }
              } catch (_) {}
            }, 350);
          } catch (err) {
            status.textContent = 'Camera permission denied — use manual lookup below.';
          }
        }
      }, 'Start Camera Scanner');

      const manualForm = h('form', { style: 'display:flex;flex-wrap:wrap;gap:8px;margin-top:10px' }, [
        input,
        h('button', { class: 'btn btn-dark', type: 'submit' }, 'Lookup QR / ID')
      ]);
      manualForm.addEventListener('submit', (e) => { e.preventDefault(); lookupPayload(input.value); });

      root.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-head' }, [h('h3', { text: tr('Scan QR Label') }), startBtn]),
        status,
        video,
        manualForm
      ]));
      root.appendChild(resultBox);
    },

    // -------------------------------------------------------------------
    // NEW MODULE F: SECURITY (CHANGE PASSWORD) & ADMIN SQLITE BACKUP
    // -------------------------------------------------------------------
    async security(root) {
      const pwForm = h('form', { class: 'form-grid' }, [
        field('Current Password', h('input', { name: 'current_password', type: 'password', required: true })),
        field('New Password (8+ chars)', h('input', { name: 'new_password', type: 'password', minlength: '8', required: true })),
        h('button', { class: 'btn btn-primary', type: 'submit' }, 'Update Password')
      ]);
      pwForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          await api('/api/auth/change-password', { method: 'POST', body: Object.fromEntries(new FormData(pwForm)) });
          pwForm.reset();
          toast('Password updated securely');
        } catch (err) { toast(err.message, true); }
      });

      root.appendChild(h('div', { class: 'card' }, [
        h('div', { class: 'card-head' }, h('h3', { text: 'Change Account Password' })),
        pwForm
      ]));

      if (state.user.role === 'admin') {
        root.appendChild(h('div', { class: 'card' }, [
          h('div', { class: 'card-head' }, [
            h('h3', { text: 'Database Snapshot Backup (SQLite)' }),
            h('a', { class: 'btn btn-dark', href: '/api/admin/backup' }, 'Download .DB Backup')
          ]),
          h('p', { style: 'margin:0;font-size:13px;color:var(--muted)', text: 'Creates a consistent point-in-time VACUUM INTO snapshot without locking active shipments or invoices.' })
        ]));
      }
    }
  };

  function buildRouteCompareSvg(baseline, optimized) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 1000 440');
    const proj = (lon, lat) => [((lon + 180) / 360) * 1000, ((82 - lat) / 142) * 440];
    const mk = (tag, attrs) => {
      const n = document.createElementNS(ns, tag);
      Object.keys(attrs).forEach((k) => n.setAttribute(k, attrs[k]));
      return n;
    };
    const land = [
      [[-168,66],[-156,71],[-125,70],[-95,69],[-78,63],[-60,55],[-64,45],[-75,35],[-81,25],[-90,29],[-97,26],[-95,18],[-87,21],[-83,10],[-79,8],[-88,14],[-105,20],[-112,31],[-124,40],[-130,54],[-148,60]],
      [[-79,9],[-68,11],[-52,4],[-35,-6],[-38,-14],[-42,-23],[-54,-34],[-65,-42],[-67,-55],[-74,-52],[-73,-37],[-71,-18],[-81,-5]],
      [[-9,37],[-9,43],[-2,43],[2,51],[8,54],[11,58],[5,61],[16,69],[30,70],[40,66],[50,55],[42,46],[28,41],[22,37],[14,41],[5,43],[-5,36]],
      [[-17,15],[-12,28],[-5,35],[10,37],[25,31],[33,31],[43,12],[51,11],[41,-4],[35,-24],[25,-34],[18,-34],[12,-16],[9,4],[-8,5]],
      [[28,41],[40,66],[70,72],[110,73],[140,70],[170,66],[160,55],[140,52],[135,44],[125,39],[121,31],[118,22],[108,16],[103,1],[96,17],[88,22],[80,8],[72,20],[62,25],[50,29],[43,13],[34,30]],
      [[114,-22],[124,-16],[136,-12],[144,-15],[153,-26],[150,-37],[138,-35],[124,-33],[115,-34]]
    ];
    land.forEach((ring) => {
      svg.appendChild(mk('path', {
        d: ring.map((pt, i) => (i === 0 ? 'M' : 'L') + proj(pt[0], pt[1]).map((v) => v.toFixed(1)).join(' ')).join(' ') + ' Z',
        fill: '#181b1e', stroke: 'rgba(247,245,239,0.14)', 'stroke-width': 0.8
      }));
    });
    const drawSeq = (seq, color, dash, width) => {
      for (let i = 0; i < seq.length - 1; i++) {
        const a = proj(seq[i].lon, seq[i].lat);
        const b = proj(seq[i + 1].lon, seq[i + 1].lat);
        const mx = (a[0] + b[0]) / 2;
        const my = (a[1] + b[1]) / 2 - Math.min(48, Math.hypot(b[0] - a[0], b[1] - a[1]) * 0.14);
        svg.appendChild(mk('path', {
          d: 'M' + a[0].toFixed(1) + ' ' + a[1].toFixed(1) + ' Q' + mx.toFixed(1) + ' ' + my.toFixed(1) + ' ' + b[0].toFixed(1) + ' ' + b[1].toFixed(1),
          fill: 'none', stroke: color, 'stroke-width': width, 'stroke-dasharray': dash
        }));
      }
    };
    drawSeq(baseline || [], 'rgba(247,245,239,0.34)', '5 6', 1.6);
    drawSeq(optimized || [], '#f05c4c', '', 2.6);
    (optimized || []).forEach((st, idx) => {
      const p = proj(st.lon, st.lat);
      svg.appendChild(mk('circle', { cx: p[0], cy: p[1], r: 9, fill: idx === 0 ? '#f7f5ef' : '#c94032', stroke: '#0a0b0c', 'stroke-width': 1.5 }));
      const num = mk('text', { x: p[0], y: p[1] + 3.5, 'text-anchor': 'middle', fill: idx === 0 ? '#141516' : '#fff', 'font-size': '10', 'font-weight': '700' });
      num.textContent = String(idx);
      svg.appendChild(num);
      const isLeft = /rotterdam|chicago|los angeles|mumbai/i.test(st.name);
      const dyOff = /hamburg/i.test(st.name) ? -6 : (/rotterdam/i.test(st.name) ? 7 : 3);
      const lb = mk('text', { x: p[0] + (isLeft ? -12 : 12), y: p[1] + dyOff, 'text-anchor': isLeft ? 'end' : 'start', fill: '#f7f5ef', 'font-size': '10', 'font-weight': '700' });
      lb.textContent = st.name;
      svg.appendChild(lb);
    });
    return svg;
  }

  function kpi(label, val, sub) {
    return h('div', { class: 'kpi' }, [
      h('div', { class: 'kpi-label', text: label }),
      h('div', { class: 'kpi-val', text: String(val) }),
      sub ? h('div', { class: 'kpi-sub', text: sub }) : null
    ]);
  }

  function go(viewKey, label) {
    state.view = viewKey;
    renderNav();
    loadView(viewKey, label);
  }

  function showApp() {
    state.view = 'dashboard';
    state.currency = (state.config && state.config.currency) || 'USD';
    const currSel = document.getElementById('curr-select');
    if (currSel) currSel.value = state.currency;
    const offBtn = document.getElementById('offline-toggle');
    if (offBtn) offBtn.classList.toggle('hidden', state.user.role !== 'driver');
    setQueue(getQueue());
    document.getElementById('auth-screen').classList.add('hidden');
    document.getElementById('app-shell').classList.remove('hidden');
    document.getElementById('sb-user-name').textContent = state.user.name;
    document.getElementById('sb-user-role').textContent = state.user.role;
    document.getElementById('env-pill').textContent = ((state.config && state.config.paymentProvider) || 'sandbox').toUpperCase();
    applyChromeI18n();
    renderNav();
    loadView('dashboard');
  }

  // Dark / Light Mode & EN/HI Language Toggles
  document.getElementById('theme-toggle').addEventListener('click', () => {
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    localStorage.setItem('ironline_theme', state.theme);
    applyTheme();
  });

  document.getElementById('lang-toggle').addEventListener('click', () => {
    state.lang = state.lang === 'hi' ? 'en' : 'hi';
    localStorage.setItem('ironline_lang', state.lang);
    applyChromeI18n();
    renderNav();
    let curLabel = '';
    navSectionsForRole(state.user.role).forEach((sec) => {
      sec.items.forEach(([k, lb]) => { if (k === state.view) curLabel = tr(lb); });
    });
    if (curLabel) document.getElementById('view-title').textContent = curLabel;
    loadView(state.view, curLabel || undefined);
    toast(state.lang === 'hi' ? 'भाषा: हिंदी चालू' : 'Language: English');
  });

  // Global Ctrl+K Command Palette
  const cmdkModal = document.getElementById('cmdk-modal');
  const cmdkInput = document.getElementById('cmdk-input');
  const cmdkResults = document.getElementById('cmdk-results');
  let cmdkTimer = 0;

  function openCmdk() {
    if (!state.user) return;
    cmdkModal.classList.remove('hidden');
    cmdkInput.value = '';
    cmdkInput.focus();
    renderCmdk('');
  }
  function closeCmdk() { cmdkModal.classList.add('hidden'); }

  async function renderCmdk(q) {
    cmdkResults.innerHTML = '';
    const low = q.trim().toLowerCase();
    const modItems = [];
    navSectionsForRole(state.user.role).forEach((sec) => {
      sec.items.forEach(([k, lb]) => {
        if (!low || lb.toLowerCase().includes(low) || tr(lb).toLowerCase().includes(low) || k.includes(low)) {
          modItems.push({ view: k, kind: 'Module', title: tr(lb), sub: sec.group });
        }
      });
    });
    let liveItems = [];
    if (low.length >= 2) {
      try {
        const r = await api('/api/search?q=' + encodeURIComponent(low));
        liveItems = r.results || [];
      } catch (_) {}
    }
    const all = liveItems.concat(modItems).slice(0, 12);
    if (!all.length) {
      cmdkResults.appendChild(h('div', { class: 'cmdk-item', text: 'No matches found.' }));
      return;
    }
    all.forEach((it) => {
      cmdkResults.appendChild(h('button', {
        type: 'button',
        class: 'cmdk-item',
        onclick: () => { closeCmdk(); go(it.view, it.kind === 'Module' ? it.title : undefined); }
      }, [
        h('div', null, [h('strong', { text: it.title }), h('div', null, h('small', { text: it.sub }))]),
        h('span', { class: 'pill pill-muted', text: it.kind })
      ]));
    });
  }

  document.getElementById('cmdk-btn').addEventListener('click', openCmdk);
  cmdkModal.addEventListener('click', (e) => { if (e.target === cmdkModal) closeCmdk(); });
  cmdkInput.addEventListener('input', () => {
    clearTimeout(cmdkTimer);
    cmdkTimer = setTimeout(() => renderCmdk(cmdkInput.value), 120);
  });
  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (cmdkModal.classList.contains('hidden')) openCmdk();
      else closeCmdk();
    } else if (e.key === 'Escape' && !cmdkModal.classList.contains('hidden')) {
      closeCmdk();
    }
  });

  document.getElementById('curr-select').addEventListener('change', (e) => {
    state.currency = e.target.value;
    loadView(state.view);
    toast('Display currency switched to ' + state.currency);
  });

  document.getElementById('offline-toggle').addEventListener('click', (e) => {
    state.simOffline = !state.simOffline;
    e.target.textContent = 'Offline: ' + (state.simOffline ? 'ON' : 'OFF');
    e.target.classList.toggle('btn-primary', state.simOffline);
    e.target.classList.toggle('btn-outline', !state.simOffline);
    toast(state.simOffline ? 'Offline mode simulated — GPS/POD actions will queue locally' : 'Back online — click Sync if items are queued');
  });

  document.getElementById('sync-btn').addEventListener('click', flushQueue);

  function showAuth() {
    document.getElementById('app-shell').classList.add('hidden');
    document.getElementById('auth-screen').classList.remove('hidden');
    const demoBox = document.getElementById('demo-roles');
    if (state.config && state.config.demoHint) {
      demoBox.classList.remove('hidden');
    }
  }

  // Auth Events
  document.querySelectorAll('.auth-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.auth-tab').forEach((t) => t.classList.toggle('active', t === tab));
      const mode = tab.getAttribute('data-auth-tab');
      document.getElementById('login-form').classList.toggle('hidden', mode !== 'login');
      document.getElementById('register-form').classList.toggle('hidden', mode !== 'register');
      document.getElementById('auth-error').textContent = '';
    });
  });

  document.querySelectorAll('[data-quick-email]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const f = document.getElementById('login-form');
      f.elements.email.value = btn.getAttribute('data-quick-email');
      if (state.config?.demoHint?.password) f.elements.password.value = state.config.demoHint.password;
    });
  });

  document.getElementById('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('auth-error');
    errEl.textContent = '';
    try {
      const r = await api('/api/auth/login', { method: 'POST', body: Object.fromEntries(new FormData(e.target)) });
      state.user = r.user;
      showApp();
    } catch (err) { errEl.textContent = err.message; }
  });

  document.getElementById('register-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('auth-error');
    errEl.textContent = '';
    try {
      const r = await api('/api/auth/register', { method: 'POST', body: Object.fromEntries(new FormData(e.target)) });
      state.user = r.user;
      showApp();
    } catch (err) { errEl.textContent = err.message; }
  });

  document.getElementById('logout-btn').addEventListener('click', async () => {
    await api('/api/auth/logout', { method: 'POST' });
    state.user = null;
    showAuth();
  });

  document.getElementById('notif-btn').addEventListener('click', () => go('notifications', 'Notifications'));
  document.getElementById('sb-toggle').addEventListener('click', () => document.getElementById('sidebar').classList.add('is-open'));
  document.getElementById('sb-close').addEventListener('click', () => document.getElementById('sidebar').classList.remove('is-open'));

  // Boot
  api('/api/auth/me').then((r) => {
    state.config = r.config;
    state.user = r.user;
    if (state.user) showApp();
    else showAuth();
  }).catch(() => showAuth());
})();
