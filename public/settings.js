// Settings view: link integrations (tokens are validated by the server and stored outside the
// repo; they never come back to the page) and edit ~/.config/devtower/config.json.
// Relies on window.cockpit exposed by app.js.
const C = window.cockpit;
const { state, api, esc } = C;

state.settings = { data: null, form: null, repos: [], suggest: null, busy: '', msg: null, dirty: false };
const S = state.settings;
{ // result of the Google consent screen (the server redirects back with ?google=ok:email | error:reason)
  const g = new URLSearchParams(location.search).get('google');
  if (g) {
    S.msg = g.startsWith('ok:') ? { text: `Gmail conectado como ${g.slice(3)}` } : { err: true, text: `Gmail: ${g.slice(6)}` };
    history.replaceState(null, '', location.pathname + location.hash);
  }
}

const getJson = async (url, body) => {
  const res = await api(url, body);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
};
const load = async () => {
  try {
    S.data = await getJson('/api/settings');
    if (!S.dirty) S.form = structuredClone(S.data.config);
    if (S.form.github.org && !S.repos.length) loadRepos(S.form.github.org);
  } catch (e) { S.msg = { err: true, text: e.message }; }
  C.render();
};
const loadRepos = async (org) => {
  try { S.repos = (await getJson(`/api/settings/repos?org=${encodeURIComponent(org)}`)).repos; } catch { S.repos = []; }
  C.render();
};

// config changes restart the server (autostart) → wait for it and reload the page
const afterRestart = async (mode) => {
  if (mode === 'manual') { S.msg = { text: 'Guardado. Reiniciá devtower (npm run down && npm run up) para aplicarlo.' }; C.render(); return; }
  if (mode !== 'auto') return;
  S.busy = 'Reiniciando devtower con la configuración nueva…';
  C.render();
  await new Promise((r) => setTimeout(r, 1500));
  for (let i = 0; i < 40; i += 1) {
    try { if ((await fetch('/config.js', { cache: 'no-store' })).ok) { location.reload(); return; } } catch { /* still restarting */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  S.busy = '';
  S.msg = { err: true, text: 'devtower no volvió a responder. Probá npm run up.' };
  C.render();
};

const setPath = (obj, path, value) => {
  const keys = path.split('.');
  let o = obj;
  keys.slice(0, -1).forEach((k) => { o = o[k]; });
  o[keys.at(-1)] = value;
};
const field = (path, label, value, { placeholder = '', type = 'text', hint = '' } = {}) => `<label class="sfield"><span>${label}</span>
  <input type="${type}" data-path="${path}" value="${esc(value ?? '')}" placeholder="${esc(placeholder)}" autocomplete="off" spellcheck="false">${hint ? `<small>${hint}</small>` : ''}</label>`;
const pill = (ok, text) => `<span class="spill ${ok === true ? 'ok' : ok === false ? 'bad' : ''}">${ok === true ? '●' : ok === false ? '○' : '◌'} ${esc(text)}</span>`;
const tokenRow = (name, label, linked, extra = '') => `<div class="stoken">
  <input type="password" id="tok-${name}" placeholder="${linked ? 'Pegá un token nuevo para reemplazarlo' : label}" autocomplete="off">
  <button class="btn sm primary" data-st="link" data-name="${name}">${linked ? 'Reemplazar' : 'Vincular'}</button>
  ${linked ? `<button class="btn sm ghost" data-st="unlink" data-name="${name}">Desvincular</button>` : ''}${extra}</div>`;
// what each integration enables, what it needs and what it does with your data
const ABOUT = {
  github: {
    what: 'Tus PRs y los que te toca revisar, sus validaciones de CI, el estado de master y tus métricas. También encuentra los PRs de cada tarea de ' + trk() + '.',
    details: ['Usa la sesión de GitHub CLI (<code>gh auth login</code>): devtower no guarda ningún token de GitHub.',
      'Solo lee. No comenta, aprueba ni mergea: esas acciones las hacés vos en GitHub o con Claude cuando lo pedís.',
      'Se actualiza solo cada 5 minutos.'],
  },
  mirror: {
    what: 'La sección Tareas leída desde Mirror (Bemmoly), el tracker que reemplaza a Jira. Solo lectura.',
    details: ['Necesita estar en la VPN y un token personal de Bemmoly. Tiene exactamente tus permisos.', 'No comenta, no mueve estados ni cierra tareas. Si está activo, tiene prioridad sobre Jira.'],
  },
  jira: {
    what: 'La sección Tareas: tu sprint como el tablero de Jira, el próximo sprint, comentar, mover estado (también arrastrando), verificar deploy y cerrar tareas.',
    details: ['Necesita el sitio, el email de tu cuenta y un API token personal. Tiene exactamente tus permisos de Jira.',
      'El token se valida antes de guardarse y queda en el llavero del sistema, no en el archivo de config.',
      'Lee cada 5 minutos. Escribe (comentarios, cambios de estado) solo cuando lo confirmás.'],
  },
  slack: {
    what: 'La sección Slack y Hoy: DMs, menciones e hilos de los últimos 7 días donde te deben respuesta, y responderlos sin salir.',
    details: ['Necesita una app de Slack propia (se crea en un minuto con el manifest) y su User OAuth Token.',
      'Permisos: leer conversaciones donde estás, buscar mensajes, y escribir como vos (<code>chat:write</code>).',
      'Nunca envía nada solo: cada mensaje sale cuando tocás Enviar. Claude redacta únicamente si se lo pedís.'],
  },
  clockify: {
    what: 'Registro de horas: iniciar, pausar y cortar el timer de una tarea y usar tus bloques de tiempo recurrentes.',
    details: ['Necesita tu API key personal de Clockify.', 'Con la integración desactivada, devtower usa su registro de tiempo propio (vista Tiempo).'],
  },
  google: {
    what: 'Correo en Hoy y Casos: los hilos de Gmail de los últimos 7 días que esperan tu respuesta (no leídos, destacados o importantes; sin promociones ni redes).',
    details: ['Solo lectura: devtower nunca envía, borra, mueve ni marca como leído ningún correo.',
      'Con contraseña de aplicación entra por IMAP (sin proyecto de Google Cloud). Si tu admin de Workspace desactivó IMAP o las contraseñas de aplicación, usá la alternativa OAuth.',
      'Necesita un cliente OAuth tipo «Aplicación de escritorio» de tu proyecto de Google Cloud (se crea una vez). Su ID y secret, y el token de acceso, se guardan en el llavero.',
      'Si el proyecto está en modo «Prueba», agregá tu cuenta como usuario de prueba.'],
  },
  claude: {
    what: 'Las acciones con IA: redactar respuestas y comentarios, revisar PRs, investigar CI o logs, y los hilos de trabajo.',
    details: ['Usa tu instalación de Claude Code y tu cuota.', 'Nunca corre sola: leer, refrescar y navegar no usa IA. Cada acción con IA está marcada y abre un hilo que podés ver y cortar.'],
  },
  general: { what: 'Datos para que devtower funcione en tu máquina.', details: [] },
  deploy: {
    what: 'El botón «¿En prod?» de cada tarea: corre tu script sobre cada PR de la tarea y sus subtareas y te dice si ya está desplegado.',
    details: ['Cualquier script tuyo sirve: devtower le pasa la URL del PR en <code>{url}</code> y lee el código de salida.',
      'Salidas: <code>0</code> en prod · <code>2</code> sin mergear · <code>3</code> mergeado sin tag de release · <code>4</code> tiene tag pero falta deploy.',
      'Si imprime «Primer tag que incluye el PR: X» y «Tag actual en producción: Y», se muestran.',
      'Los PRs de repos que no están en la lista se marcan como «mergeado» sin verificar.'],
  },
  notify: {
    what: 'Te avisa cuando algo espera tu respuesta: mensajes y menciones en Slack, comentarios en tus tareas de ' + trk() + ', cambios pedidos o CI rojo en tus PRs, reviews pedidas, master roto y hilos de Claude que terminaron.',
    details: ['Revisa cada minuto con consultas livianas. La primera vez solo registra lo existente: no te avisa de lo viejo.',
      'Todo es opt-in: activá abajo las fuentes que quieras. Las activadas aparecen en 🔔 (y el número en el título de la pestaña); la notificación de macOS es opcional.',
      'Llegan como notificaciones de macOS a nombre de devtower (se compila con <code>npm run notifier</code>, sin paquetes). Si macOS las bloquea, avisa el navegador mientras devtower está abierto.'],
  },
  workweek: {
    what: 'Tu semana laboral para las métricas: qué días y en qué horario trabajás. Las horas registradas fuera de eso se muestran como extra, y los tiempos de PRs y tareas dejan de contar los días no laborables.',
    details: ['Solo afecta cómo se calculan y muestran las métricas; no cambia nada en Clockify, ' + trk() + ' ni GitHub.',
      'Con «Descontar días no laborables», un PR abierto el viernes y mergeado el lunes cuenta 24 h en vez de 72 h.',
      'Las horas se reparten por el horario de tu equipo (zona horaria de esta máquina).'],
  },
  gmailq: {
    what: 'Qué correos entran como casos. Cuanto más angosto, menos ruido y menos análisis gastando cuota.',
    details: ['Por defecto: últimos 3 días, no leídos o destacados, dirigidos a vos, sin notificaciones de GitHub ni respuestas automáticas.'],
  },
  cases: {
    what: 'Casos: Claude analiza en segundo plano lo que necesita tu atención y te deja una propuesta, dudas para decidir y acciones listas para aprobar.',
    details: ['Solo lectura: puede leer tus repos, el hilo completo, tickets y PRs; nunca envía, comenta ni edita nada. Cada acción la aprobás vos con un click.',
      'Corre una vez al día a la hora que elijas (por defecto 08:00 según el reloj del sistema) y solo analiza los casos que todavía no se relevaron, sobre el proyecto de cada tarea. Gasta cuota de Claude: se hacen de a uno, los más urgentes primero. Podés lanzarlo a mano desde Casos o apagarlo.'],
  },
  links: { what: 'Atajos a tus herramientas (CI, logs, APM, docs…). Se abren con ⌘K desde cualquier sección.', details: [] },
};
const about = (key) => {
  const a = ABOUT[key];
  if (!a) return '';
  return `<p class="sabout">${a.what}</p>${a.details.length ? `<details class="sdetails"><summary>Qué necesita y qué hace con tus datos</summary><ul>${a.details.map((x) => `<li>${x}</li>`).join('')}</ul></details>` : ''}`;
};
const card = (title, status, body, key) => `<section class="scard"><header><h3>${title}</h3>${status}</header>${about(key)}${body}</section>`;
// providers.<key>.enabled: off by default; the card body is hidden until ticked
const providerCard = (title, key, status, body, aboutKey) => {
  const on = S.form.providers?.[key]?.enabled === true;
  const toggle = `<label class="cf-check ptoggle"><input type="checkbox" data-provider="${key}" ${on ? 'checked' : ''}> Activar ${title}</label>`;
  return card(title, on ? status : pill(null, 'desactivado'), `${toggle}${on ? body : '<p class="note">Desactivado: no se hacen consultas ni se muestran datos. Activalo para configurarlo.</p>'}`, aboutKey);
};

const renderSettings = () => {
  if (!S.data || !S.form) { if (!S.loading) { S.loading = true; load(); } return '<div class="empty">Leyendo la configuración…</div>'; }
  const d = S.data;
  const f = S.form;
  const gh = d.github;
  const ghStatus = !gh.installed ? pill(false, 'gh no instalado') : gh.user ? pill(true, `@${gh.user}`) : pill(false, 'sin sesión');
  const orgs = [...new Set([...gh.orgs, f.github.org].filter(Boolean))];
  const repoChoices = [...new Set([...f.github.coreRepos, ...S.repos.slice(0, S.allRepos ? 60 : 8)])];
  const github = card('GitHub', ghStatus, `
    ${!gh.installed ? '<p class="note">Instalá GitHub CLI: <a class="lnk" target="_blank" href="https://cli.github.com">cli.github.com</a></p>' : ''}
    ${gh.installed && !gh.user ? '<p class="note">Iniciá sesión en una terminal con <code>gh auth login</code> y tocá «Verificar».</p>' : ''}
    <label class="sfield"><span>Org</span><small>Donde buscar los PRs de cada ticket</small><select data-path="github.org"><option value="">—</option>${orgs.map((o) => `<option ${o === f.github.org ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select></label>
    <div class="sfield"><span>Repos a vigilar</span><small>Su rama principal aparece en PRs → Master y métricas, y si se rompe te avisa en Hoy</small><div class="schips">${repoChoices.map((r) => `<label class="chip ${f.github.coreRepos.includes(r) ? 'on' : ''}"><input type="checkbox" data-repo="${esc(r)}" ${f.github.coreRepos.includes(r) ? 'checked' : ''}>${esc(r)}</label>`).join('') || '<span class="note">Elegí una org</span>'}
      ${!S.allRepos && S.repos.length > 8 ? `<button class="btn sm ghost" data-st="all-repos">ver todos (${S.repos.length})</button>` : ''}</div></div>
    <div class="acts"><button class="btn sm ghost" data-st="refresh">Verificar</button></div>`, 'github');

  const jira = providerCard('Jira', 'jira', d.jira.linked ? pill(true, d.jira.user) : d.jira.error ? pill(false, d.jira.error) : pill(null, 'sin vincular'), `
    ${field('jira.site', 'Sitio', f.jira.site, { placeholder: 'https://tu-empresa.atlassian.net' })}
    ${field('jira.email', 'Email de la cuenta', f.jira.email, { placeholder: 'vos@empresa.com' })}
    <p class="note">API token: <a class="lnk" target="_blank" href="https://id.atlassian.com/manage-profile/security/api-tokens">id.atlassian.com → Create API token</a></p>
    ${tokenRow('jira', 'API token de Atlassian', d.jira.linked)}
    ${field('jira.ticketPattern', 'Patrón de clave de ticket (regex)', f.jira.ticketPattern, { hint: 'Cómo reconocer tus tickets (ej. ABC-123) en hilos, ramas y títulos de PR para vincularlos con la tarea' })}
    ${field('jira.supportLabels', 'Etiquetas de tareas reportadas por clientes', f.jira.supportLabels.join(', '), { hint: 'Tareas que reportó un cliente: al cerrarlas devtower te pide confirmar que lo validaste por impersonate' })}
    ${S.suggest ? `<p class="note">Tus proyectos: <b>${esc(S.suggest.projects.join(', ') || '—')}</b> · etiquetas: ${S.suggest.labels.map((l) => `<button class="chip" data-label="${esc(l)}">${esc(l)}</button>`).join(' ') || '—'}</p>` : ''}
    <div class="acts">${d.jira.linked ? '<button class="btn sm ghost" data-st="suggest" title="Sugiere patrón y etiquetas a partir de tus tareas">Detectar desde mis tareas</button>' : ''}</div>`, 'jira');

  const mirror = providerCard('Mirror (Bemmoly)', 'mirror', d.mirror?.linked ? pill(true, 'token guardado') : pill(null, 'sin vincular'), `
    ${field('mirror.site', 'Sitio (opcional)', f.mirror?.site, { placeholder: 'https://mirror.tu-empresa.com', hint: 'Dirección de tu Mirror; si es interno, hace falta la VPN. Guardá los cambios antes de vincular.' })}
    ${field('mirror.issueUrl', 'Enlace de cada tarea', f.mirror?.issueUrl, { placeholder: '{site}/work/issue/{key}', hint: 'Plantilla con {key} (y opcional {site}). Vacío = {site}/work/issue/{key}.' })}
    <p class="note">Token personal de Bemmoly (el mismo del conector MCP). Reemplaza a Jira en Tareas; es de solo lectura. Las tareas se buscan por tu nombre de Config → General.</p>
    ${tokenRow('mirror', 'Token de Mirror', d.mirror?.linked)}`, 'mirror');

  const slack = providerCard('Slack', 'slack', d.slack.linked ? pill(true, `${d.slack.user} · ${d.slack.team}`) : d.slack.error ? pill(false, d.slack.error) : pill(null, 'sin vincular'), `
    ${d.slack.linked ? '' : `<ol class="ssteps"><li><button class="btn sm" data-st="manifest">Copiar manifest</button> y abrí <a class="lnk" target="_blank" href="https://api.slack.com/apps?new_app=1">api.slack.com/apps</a> → <b>From an app manifest</b> → pestaña JSON → pegalo</li>
      <li><b>Install to Workspace</b> y copiá el <b>User OAuth Token</b> (xoxp-…)</li><li>Pegalo acá abajo</li></ol>`}
    ${tokenRow('slack', 'User OAuth Token xoxp-…', d.slack.linked)}
    `, 'slack');

  const clockify = providerCard('Clockify', 'clockify', d.clockify.linked ? pill(true, d.clockify.user) : d.clockify.error ? pill(false, d.clockify.error) : pill(null, 'sin vincular'), `
    <p class="note">API key: <a class="lnk" target="_blank" href="https://app.clockify.me/user/preferences#advanced">Clockify → Preferences → Advanced → API</a></p>
    ${tokenRow('clockify', 'API key de Clockify', d.clockify.linked)}`, 'clockify');

  const g = d.google || {};
  const google = card('Gmail', g.linked ? pill(true, g.email) : g.configured ? pill(null, 'falta autorizar') : pill(null, 'sin vincular'), `
    ${g.linked ? '' : `<ol class="ssteps"><li>Creá una <a class="lnk" target="_blank" href="https://myaccount.google.com/apppasswords"><b>contraseña de aplicación</b></a> (requiere verificación en 2 pasos): son 16 letras</li>
      <li>Pegá tu email y esa contraseña acá abajo y tocá Conectar</li></ol>
    <div class="stoken"><input id="g-email" type="email" placeholder="tu-email@gmail.com / empresa.com" autocomplete="off" spellcheck="false"></div>
    <div class="stoken"><input type="password" id="g-app" placeholder="Contraseña de aplicación (16 letras)" autocomplete="off">
      <button class="btn sm primary" data-st="gmail-imap">Conectar</button></div>
    <details class="sdetails"><summary>Alternativa: Google OAuth (proyecto de Google Cloud)</summary>
    <ol class="ssteps"><li>En <a class="lnk" target="_blank" href="https://console.cloud.google.com/apis/library/gmail.googleapis.com">Google Cloud</a> habilitá la <b>Gmail API</b></li>
      <li><a class="lnk" target="_blank" href="https://console.cloud.google.com/apis/credentials">Credenciales</a> → Crear → <b>ID de cliente de OAuth</b> → tipo <b>Aplicación de escritorio</b></li>
      <li>Pantalla de consentimiento: agregá tu cuenta como usuario de prueba. Pegá acá abajo el ID y el secret y tocá Conectar</li></ol>
    <div class="stoken"><input id="g-id" placeholder="Client ID (….apps.googleusercontent.com)" autocomplete="off" spellcheck="false"></div>
    <div class="stoken"><input type="password" id="g-secret" placeholder="Client secret" autocomplete="off">
      <button class="btn sm primary" data-st="google-connect">Conectar con Google</button></div></details>`}
    ${g.linked ? '<div class="acts"><button class="btn sm ghost" data-st="google-unlink">Desconectar</button></div>' : ''}`, 'google');

  const claude = card('Claude Code', d.claude.installed ? pill(true, d.claude.version) : pill(false, 'no instalado'),
    d.claude.installed ? '' : '<p class="note">Instalalo desde <a class="lnk" target="_blank" href="https://claude.com/claude-code">claude.com/claude-code</a>.</p>', 'claude');

  const general = card('General', '', `
    ${field('user.name', 'Tu nombre', f.user.name, { hint: 'Para el saludo de Hoy' })}
    ${field('reposDir', 'Carpeta de tus repos', f.reposDir, { placeholder: '~/Projects', hint: 'Donde tenés los clones: los hilos de Claude de un PR o tarea se abren en el repo correcto' })}
    ${field('logs.hint', 'Cómo buscar en tus logs (para Claude)', f.logs.hint, { placeholder: 'Ej: usá la skill X para nginx y la Y para logs de app', hint: 'Se agrega cuando pedís «Logs» en una tarea o PR' })}`, 'general');

  const deploy = card('Verificación de deploy', f.deployCheck.command ? pill(true, 'configurada') : pill(null, 'desactivada'), `
    ${field('deployCheck.command', 'Comando ({url} = URL del PR)', f.deployCheck.command, { placeholder: '~/scripts/is-pr-in-prod.sh {url}', hint: 'Salida: 0 en prod · 2 sin mergear · 3 sin tag · 4 falta deploy' })}
    ${field('deployCheck.repos', 'Repos que verifica (owner/repo, coma)', f.deployCheck.repos.join(', '), { hint: 'Solo repos con releases que tu script entiende' })}`, 'deploy');

  const WD = [[1, 'Lun'], [2, 'Mar'], [3, 'Mié'], [4, 'Jue'], [5, 'Vie'], [6, 'Sáb'], [0, 'Dom']];
  const ww = f.workweek || { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00', skipOffDays: true };
  const workweek = card('Semana laboral', `<span class="spill">${ww.days.length} días</span>`, `
    <div class="sfield"><span>Días laborables</span><div class="schips">${WD.map(([d, l]) => `<label class="chip ${ww.days.includes(d) ? 'on' : ''}"><input type="checkbox" data-ww-day="${d}" ${ww.days.includes(d) ? 'checked' : ''}>${l}</label>`).join('')}</div></div>
    <div class="sgrid inner"><label class="sfield"><span>Entrada</span><input type="time" data-path="workweek.start" value="${esc(ww.start)}"></label>
      <label class="sfield"><span>Salida</span><input type="time" data-path="workweek.end" value="${esc(ww.end)}"></label></div>
    <label class="cf-check"><input type="checkbox" data-ww-skip ${ww.skipOffDays !== false ? 'checked' : ''}> Descontar días no laborables en los tiempos de PRs y tareas</label>`, 'workweek');

  const links = card('Accesos rápidos (⌘K)', `<span class="spill">${f.links.length}</span>`, `
    <div class="slinks">${f.links.map((l, i) => `<div class="slink">
      <input data-link="${i}" data-k="icon" value="${esc(l.icon)}" maxlength="2" class="icon">
      <input data-link="${i}" data-k="name" value="${esc(l.name)}" placeholder="Nombre">
      <input data-link="${i}" data-k="url" value="${esc(l.url)}" placeholder="https://…">
      <input data-link="${i}" data-k="group" value="${esc(l.group)}" placeholder="Grupo" class="group">
      <button class="btn sm ghost" data-st="link-del" data-i="${i}" title="Quitar">✕</button></div>`).join('')}</div>
    <div class="acts"><button class="btn sm" data-st="link-add">+ Agregar acceso</button></div>`, 'links');

  const NOTIFY = [['slack', 'Slack: DMs, menciones y respuestas'], ['jira', 'Tareas: comentarios en tus tareas'], ['github', 'PRs: cambios pedidos, comentarios, CI, reviews'],
    ['master', 'Master/main en rojo'], ['claude', 'Hilos de Claude que terminaron'], ['native', 'Notificación de macOS (además de 🔔)'], ['slackNative', 'Slack también como notificación de macOS (si no, solo en 🔔)']];
  const gm = card('Correo que cuenta como pendiente', '', `
    ${field('gmail.days', 'Días hacia atrás', f.gmail?.days ?? 3, { type: 'number', hint: 'Solo hilos con actividad en estos días' })}
    <label class="cf-check"><input type="checkbox" data-gmail-pref="onlyDirect" ${f.gmail?.onlyDirect ? 'checked' : ''}> Solo correos dirigidos a mí (sin notificaciones automáticas ni copias)</label>
    ${field('gmail.excludeSenders', 'Remitentes ignorados', (f.gmail?.excludeSenders || []).join(', '), { hint: 'Emails o fragmentos separados por coma (ej. notifications@github.com, jenkins). También podés silenciar un remitente desde un caso.' })}
    <p class="note">Siempre solo no leídos o destacados; nunca promociones, redes ni foros.</p>`, 'gmailq');
  const cases = card('Casos (análisis automático)', '', `
    <label class="cf-check"><input type="checkbox" data-case-pref="auto" ${f.cases?.auto ? 'checked' : ''}> Que Claude analice solo los casos nuevos (tareas del sprint, Slack, Gmail), una vez al día</label>
    ${field('cases.at', 'Hora de la corrida diaria (HH:MM)', f.cases?.at ?? '08:00', { placeholder: '08:00' })}
    ${field('cases.timezone', 'Zona horaria', f.cases?.timezone ?? '', { placeholder: 'vacío = horario del sistema', hint: `Dejalo vacío para usar el reloj de esta máquina (${Intl.DateTimeFormat().resolvedOptions().timeZone}) o poné otra, ej. America/Argentina/Buenos_Aires` })}
    ${field('cases.maxPerRun', 'Máximo de casos por corrida', f.cases?.maxPerRun ?? 15, { type: 'number', hint: 'Cada análisis usa tu cuota de Claude. Se hacen de a uno, los más urgentes primero.' })}`, 'cases');
  const notify = card('Notificaciones', `<button class="btn sm ghost" data-st="notify-test">Probar</button>`, `
    <div class="schecks">${NOTIFY.map(([k, l]) => `<label class="cf-check"><input type="checkbox" data-notify-pref="${k}" ${f.notify?.[k] === true ? 'checked' : ''}> ${l}</label>`).join('')}</div>`, 'notify');

  return `<div class="settings-view">
    <div class="sintro"><p>Todo es opcional: vinculá lo que uses y el resto de devtower sigue funcionando. Los datos se leen desde tu máquina con tus propias credenciales; no pasan por ningún servidor de devtower.</p>
      <p class="note">Preferencias en <code>${esc(d.file)}</code> · tokens en el llavero del sistema, nunca en ese archivo.</p></div>
    ${S.msg ? `<div class="banner ${S.msg.err ? 'err' : ''}" role="status">${esc(S.msg.text)}</div>` : ''}
    ${S.busy ? `<div class="banner">${esc(S.busy)}</div>` : ''}
    <h3 class="sect-title">Integraciones</h3><div class="sgrid">${github}${mirror}${jira}${slack}${google}${clockify}${claude}</div>
    <h3 class="sect-title">Preferencias</h3><div class="sgrid">${general}${deploy}</div><div class="sgrid">${notify}${workweek}</div><div class="sgrid">${cases}${gm}</div>${links}
    <div class="ssave ${S.dirty ? 'on' : ''}"><span>${S.dirty ? 'Hay cambios sin guardar' : 'Sin cambios'}</span>
      <button class="btn ghost" data-st="discard" ${S.dirty ? '' : 'disabled'}>Descartar</button>
      <button class="btn primary" data-st="save" ${S.dirty && !S.busy ? '' : 'disabled'}>Guardar y aplicar</button></div>
  </div>`;
};
C.renderers.settings = renderSettings;

const markDirty = () => {
  S.dirty = true;
  const bar = document.querySelector('.ssave');
  if (bar) { bar.classList.add('on'); bar.querySelector('span').textContent = 'Hay cambios sin guardar'; bar.querySelectorAll('button').forEach((b) => { b.disabled = false; }); }
};

document.addEventListener('input', (e) => {
  const t = e.target;
  if (!S.form || !t.closest?.('.settings-view')) return;
  if (t.dataset.path) {
    const list = ['jira.supportLabels', 'deployCheck.repos', 'gmail.excludeSenders'].includes(t.dataset.path);
    setPath(S.form, t.dataset.path, list ? t.value.split(',').map((x) => x.trim()).filter(Boolean) : t.value);
    markDirty();
  } else if (t.dataset.link) { S.form.links[Number(t.dataset.link)][t.dataset.k] = t.value; markDirty(); }
});
document.addEventListener('change', (e) => {
  const t = e.target;
  if (!S.form || !t.closest?.('.settings-view')) return;
  if (t.dataset.repo) {
    const set = new Set(S.form.github.coreRepos);
    if (t.checked) set.add(t.dataset.repo); else set.delete(t.dataset.repo);
    S.form.github.coreRepos = [...set];
    markDirty(); C.render();
  } else if (t.dataset.wwDay !== undefined) {
    const set = new Set(S.form.workweek.days);
    if (t.checked) set.add(Number(t.dataset.wwDay)); else set.delete(Number(t.dataset.wwDay));
    S.form.workweek = { ...S.form.workweek, days: [...set].sort() };
    markDirty(); C.render();
  } else if (t.dataset.wwSkip !== undefined) { S.form.workweek = { ...S.form.workweek, skipOffDays: t.checked }; markDirty();
  } else if (t.dataset.gmailPref) { S.form.gmail = { ...(S.form.gmail || {}), [t.dataset.gmailPref]: t.checked }; markDirty();
  } else if (t.dataset.casePref) { S.form.cases = { ...(S.form.cases || {}), [t.dataset.casePref]: t.checked }; markDirty();
  } else if (t.dataset.provider) { S.form.providers = { ...(S.form.providers || {}), [t.dataset.provider]: { enabled: t.checked } }; markDirty(); C.render();
  } else if (t.dataset.notifyPref) { S.form.notify = { ...(S.form.notify || {}), [t.dataset.notifyPref]: t.checked }; markDirty();
  } else if (t.dataset.path === 'github.org') { S.repos = []; S.form.github.coreRepos = []; markDirty(); loadRepos(t.value); }
});

document.addEventListener('click', async (e) => {
  const b = e.target.closest('.settings-view [data-st], .settings-view [data-label]');
  if (!b) return;
  if (b.dataset.label) {
    const labels = new Set(S.form.jira.supportLabels);
    labels.add(b.dataset.label);
    S.form.jira.supportLabels = [...labels]; markDirty(); C.render(); return;
  }
  const act = b.dataset.st;
  S.msg = null;
  try {
    if (act === 'refresh') { S.data = null; S.loading = false; C.render(); return; }
    if (act === 'notify-test') {
      if ((await getJson('/api/notifications/test', {})).native) { C.toast('Notificación de macOS enviada'); return; }
      if ('Notification' in window && Notification.permission === 'default') await Notification.requestPermission();
      if ('Notification' in window && Notification.permission === 'granted') {
        new Notification('devtower · prueba', { body: 'Así te van a llegar los avisos mientras devtower está abierto.', icon: '/devtower.svg' });
        C.toast('macOS bloquea devtower: activalo en Ajustes → Notificaciones. Por ahora avisa el navegador'); return;
      }
      C.toast('Activá devtower en Ajustes del Sistema → Notificaciones (o npm run notifier)'); return;
    }
    if (act === 'gmail-imap') {
      S.busy = 'Comprobando con Gmail…'; C.render();
      const r = await getJson('/api/gmail/imap', { email: document.getElementById('g-email')?.value || '', password: document.getElementById('g-app')?.value || '' });
      S.busy = ''; S.msg = { text: `Gmail conectado como ${r.email}` }; S.data = await getJson('/api/settings'); C.render(); return;
    }
    if (act === 'google-connect') {
      const clientId = document.getElementById('g-id')?.value || '';
      const clientSecret = document.getElementById('g-secret')?.value || '';
      S.busy = 'Abriendo Google…'; C.render();
      const r = clientId || clientSecret ? await getJson('/api/google/config', { clientId, clientSecret }) : await getJson('/api/google/connect', {});
      S.busy = '';
      window.location.href = r.url; return;
    }
    if (act === 'google-unlink') {
      if (!confirm('¿Desconectar Gmail? Se borran las credenciales del llavero.')) return;
      await getJson('/api/google/unlink', {});
      S.msg = { text: 'Gmail desconectado' }; S.data = await getJson('/api/settings'); C.render(); return;
    }
    if (act === 'all-repos') { S.allRepos = true; C.render(); return; }
    if (act === 'discard') { S.form = structuredClone(S.data.config); S.dirty = false; C.render(); return; }
    if (act === 'link-add') { S.form.links.push({ name: '', url: '', icon: '↗', group: '' }); markDirty(); C.render(); return; }
    if (act === 'link-del') { S.form.links.splice(Number(b.dataset.i), 1); markDirty(); C.render(); return; }
    if (act === 'manifest') {
      const manifest = await (await fetch('/api/settings/slack-manifest')).text();
      await navigator.clipboard.writeText(manifest);
      C.toast('Manifest copiado'); return;
    }
    if (act === 'suggest') {
      S.suggest = await getJson('/api/settings/jira-suggest');
      if (S.form.jira.ticketPattern !== S.suggest.ticketPattern) { S.form.jira.ticketPattern = S.suggest.ticketPattern; markDirty(); }
      C.render(); return;
    }
    if (act === 'save') {
      S.busy = 'Guardando…'; C.render();
      const r = await getJson('/api/settings', S.form);
      Object.assign(S, { busy: '', dirty: false });
      S.form = structuredClone(r.config);
      if (C.state.metrics) { C.state.metrics.data = {}; C.state.metrics.trends = {}; } // the workweek changes every metric
      return afterRestart(r.restart);
    }
    if (act === 'link' || act === 'unlink') {
      const name = b.dataset.name;
      if (act === 'unlink' && !confirm(`¿Desvincular ${name}? Se borra el token del llavero.`)) return;
      const input = document.getElementById(`tok-${name}`);
      S.busy = act === 'link' ? 'Validando el token…' : 'Desvinculando…'; C.render();
      const r = act === 'link'
        ? await getJson('/api/settings/link', { name, token: input?.value || '', site: S.form.jira.site, email: S.form.jira.email })
        : await getJson('/api/settings/unlink', { name });
      S.busy = '';
      S.msg = { text: act === 'link' ? `${name}: vinculado como ${r.user}${r.team ? ` (${r.team})` : ''} · guardado en ${r.where}` : `${name}: desvinculado` };
      S.data = await getJson('/api/settings');
      C.render();
      if (r.restart) afterRestart(r.restart);
    }
  } catch (err) {
    S.busy = '';
    S.msg = { err: true, text: err.message };
    C.render();
  }
});
