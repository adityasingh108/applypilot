/* ============================================================================
   ApplyPilot — ui/popup/resume-tab.js
   Three import modes (paste text / upload file / demo profile), full profile
   editor (basics, summary, skills chips, experience + bullets, education,
   projects, certifications) and SAVE_PROFILE.
   Text imports go through the contract-addition message IMPORT_RESUME_TEXT so
   the heuristic parse happens in core via the SW.
   ============================================================================ */

/** Realistic demo profile (also used by the Builder tab thumbnails). */
export const DEMO_PROFILE = {
  basics: {
    name: 'Aisha Verma',
    email: 'aisha.verma@email.com',
    phone: '+1 (415) 555-0192',
    location: 'San Francisco, CA',
    links: [
      { label: 'LinkedIn', url: 'linkedin.com/in/aishaverma' },
      { label: 'GitHub', url: 'github.com/aishaverma' },
    ],
  },
  summary:
    'Senior software engineer with 6+ years building web platforms and APIs. Led a checkout redesign that lifted conversion 18% at 2M monthly users. Strong in React, TypeScript and Node.js, with a track record of shipping, mentoring and raising test culture.',
  skills: ['JavaScript', 'TypeScript', 'React', 'Node.js', 'Python', 'SQL', 'AWS', 'Docker', 'Jest', 'GraphQL'],
  experience: [
    {
      id: 'exp1',
      company: 'Finch & Co',
      role: 'Senior Software Engineer',
      location: 'San Francisco, CA',
      start: 'Mar 2022',
      end: 'Present',
      bullets: [
        { id: 'b1', text: 'Led migration of a 400k-line monolith to typed service boundaries in TypeScript, cutting build times 45%.' },
        { id: 'b2', text: 'Shipped a React design system adopted by 6 product teams, reducing UI defects 30% quarter over quarter.' },
        { id: 'b3', text: 'Owned the payments API on Node.js and AWS Lambda, handling 2.1M requests/day at 99.95% uptime.' },
      ],
    },
    {
      id: 'exp2',
      company: 'Northwind Retail Labs',
      role: 'Software Engineer',
      location: 'Seattle, WA',
      start: 'Jun 2019',
      end: 'Feb 2022',
      bullets: [
        { id: 'b4', text: 'Built the storefront search service in Node.js and Elasticsearch, improving relevance scores 22%.' },
        { id: 'b5', text: 'Introduced Jest unit and Playwright end-to-end coverage, raising the suite from 31% to 78%.' },
        { id: 'b6', text: 'Automated release pipelines with Docker and GitHub Actions, cutting deploys from 40 to 8 minutes.' },
      ],
    },
    {
      id: 'exp3',
      company: 'Delta Analytics',
      role: 'Software Engineering Intern',
      location: 'Bangalore, India',
      start: 'May 2018',
      end: 'Jul 2018',
      bullets: [
        { id: 'b7', text: 'Developed internal dashboards in Python and SQL used weekly by 40+ analysts.' },
        { id: 'b8', text: 'Cleaned and documented legacy ETL scripts, reducing nightly job failures 60%.' },
      ],
    },
  ],
  education: [
    { id: 'edu1', school: 'Georgia Institute of Technology', degree: 'M.S.', field: 'Computer Science', start: '2019', end: '2021' },
    { id: 'edu2', school: 'Delhi Technological University', degree: 'B.Tech', field: 'Computer Science', start: '2015', end: '2019' },
  ],
  projects: [
    { id: 'proj1', name: 'OpenKitchen', description: 'Recipe planning PWA (React, GraphQL) with offline-first sync and 2.3k GitHub stars.' },
    { id: 'proj2', name: 'TransitBuddy', description: 'Real-time Delhi Metro tracker built with Node.js and WebSockets.' },
  ],
  certifications: [
    { id: 'cert1', name: 'AWS Certified Developer \u2013 Associate', issuer: 'Amazon Web Services', year: '2023' },
    { id: 'cert2', name: 'Professional Cloud Developer', issuer: 'Google Cloud', year: '2022' },
  ],
};

/* ------------------------------------------------------------------ */

function clone(o) {
  try {
    return structuredClone(o);
  } catch (_) {
    return JSON.parse(JSON.stringify(o));
  }
}

function emptyProfile() {
  return {
    basics: { name: '', email: '', phone: '', location: '', links: [] },
    summary: '',
    skills: [],
    experience: [],
    education: [],
    projects: [],
    certifications: [],
  };
}

export function renderResumeTab(container, ctx) {
  const e = ctx.escapeHtml;
  let draft = ctx.state.profile ? clone(ctx.state.profile) : emptyProfile();
  const hasProfile = !!ctx.state.profile;

  container.innerHTML =
    '<h1>Resume</h1>' +
    '<p class="subtitle">Import once, tailor everywhere. Everything stays on your machine.</p>' +

    (hasProfile
      ? ''
      : '<div class="empty" style="padding-top:8px">' +
        '<span class="empty-emoji">\uD83D\uDCC4</span>' +
        '<div class="empty-title">No profile loaded yet</div>' +
        '<div class="empty-sub">Paste your resume text, upload a file, or try the demo profile \u2014 then edit anything below.</div>' +
        '</div>') +

    /* ---------- import card ---------- */
    '<div class="card">' +
    '  <div class="card-head"><h2 class="card-title">Import resume</h2></div>' +
    '  <div class="seg" id="import-seg">' +
    '    <button class="seg-btn active" data-mode="paste">Paste text</button>' +
    '    <button class="seg-btn" data-mode="file">Upload file</button>' +
    '    <button class="seg-btn" data-mode="demo">Demo profile</button>' +
    '  </div>' +
    '  <div id="import-panel" class="mt-8"></div>' +
    '</div>' +

    /* ---------- editor ---------- */
    '<div class="section-title">Profile editor</div>' +
    '<div id="resume-editor"></div>';

  const panel = container.querySelector('#import-panel');
  const editor = container.querySelector('#resume-editor');

  /* ================= import modes ================= */

  let mode = 'paste';

  function renderImportPanel() {
    container.querySelectorAll('#import-seg .seg-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.mode === mode);
    });
    if (mode === 'paste') {
      panel.innerHTML =
        '<textarea id="import-text" rows="6" placeholder="Paste your full resume text here \u2014 summary, experience, education, skills\u2026"></textarea>' +
        '<div class="hint">The background engine parses sections (SUMMARY, EXPERIENCE, EDUCATION, SKILLS\u2026) into the structured profile.</div>' +
        '<button class="btn btn-primary btn-block mt-8" id="import-text-btn">Import text</button>';
      panel.querySelector('#import-text-btn').addEventListener('click', () => importFromText(panel.querySelector('#import-text').value));
    } else if (mode === 'file') {
      panel.innerHTML =
        '<input type="file" id="import-file" accept=".txt,.md,.json">' +
        '<div class="hint">.txt / .md = raw resume text \u00B7 .json = a full ApplyPilot profile object.</div>' +
        '<div class="hint">File never leaves your browser \u2014 it is read locally with FileReader.</div>';
      panel.querySelector('#import-file').addEventListener('change', (ev) => importFromFile(ev.target.files && ev.target.files[0]));
    } else {
      panel.innerHTML =
        '<div class="row"><div style="min-width:0">' +
        '<div class="strong">Aisha Verma \u2014 Senior Software Engineer</div>' +
        '<div class="tiny muted">3 roles \u00B7 10 skills \u00B7 2 degrees \u00B7 2 certifications \u00B7 2 projects</div>' +
        '</div></div>' +
        '<button class="btn btn-primary btn-block mt-8" id="import-demo-btn">Load demo profile</button>';
      panel.querySelector('#import-demo-btn').addEventListener('click', () => importDemo());
    }
  }

  async function confirmOverwrite() {
    if (!ctx.state.profile) return true;
    return ctx.confirmDialog({
      title: 'Overwrite current profile?',
      messageHTML:
        '<p>This will replace the profile currently loaded (' +
        e(ctx.state.profile.basics && ctx.state.profile.basics.name ? ctx.state.profile.basics.name : 'untitled') +
        '). Your edits in the form below will be lost too.</p><p>Continue?</p>',
      confirmLabel: 'Overwrite',
      danger: true,
    });
  }

  async function importFromText(text) {
    const t = (text || '').trim();
    if (!t) {
      ctx.toast('Paste some resume text first.', 'error');
      return;
    }
    if (!(await confirmOverwrite())) return;
    const btn = panel.querySelector('#import-text-btn');
    await ctx.setBusy(btn, (async () => {
      try {
        const resp = await ctx.sendMessage({ type: 'IMPORT_RESUME_TEXT', text: t }); // contract addition
        if (!resp || !resp.profile) throw new Error('The parser returned no profile.');
        draft = resp.profile;
        await ctx.refresh();
        renderEditor();
        ctx.toast('Resume text imported \u2014 review the sections below.', 'success');
      } catch (err) {
        ctx.toast('Import failed: ' + err.message, 'error');
      }
    })());
  }

  function importFromFile(file) {
    if (!file) return;
    const name = file.name.toLowerCase();
    const reader = new FileReader();
    reader.onerror = () => ctx.toast('Could not read that file.', 'error');
    reader.onload = async () => {
      const raw = String(reader.result || '');
      if (name.endsWith('.json')) {
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch (err) {
          ctx.toast('Invalid JSON: ' + err.message, 'error');
          return;
        }
        if (!(await confirmOverwrite())) return;
        try {
          await ctx.sendMessage({ type: 'SAVE_PROFILE', profile: parsed });
          draft = parsed;
          await ctx.refresh();
          renderEditor();
          ctx.toast('Profile JSON imported.', 'success');
        } catch (err) {
          ctx.toast('Import failed: ' + err.message, 'error');
        }
      } else if (name.endsWith('.txt') || name.endsWith('.md')) {
        if (!raw.trim()) {
          ctx.toast('That file is empty.', 'error');
          return;
        }
        if (!(await confirmOverwrite())) return;
        try {
          const resp = await ctx.sendMessage({ type: 'IMPORT_RESUME_TEXT', text: raw }); // contract addition
          if (!resp || !resp.profile) throw new Error('The parser returned no profile.');
          draft = resp.profile;
          await ctx.refresh();
          renderEditor();
          ctx.toast('Resume imported from ' + file.name + '.', 'success');
        } catch (err) {
          ctx.toast('Import failed: ' + err.message, 'error');
        }
      } else {
        ctx.toast('Unsupported file type \u2014 use .txt, .md or .json.', 'error');
      }
    };
    reader.readAsText(file);
  }

  async function importDemo() {
    if (!(await confirmOverwrite())) return;
    const btn = panel.querySelector('#import-demo-btn');
    await ctx.setBusy(btn, (async () => {
      try {
        await ctx.sendMessage({ type: 'SAVE_PROFILE', profile: clone(DEMO_PROFILE) });
        draft = clone(DEMO_PROFILE);
        await ctx.refresh();
        renderEditor();
        ctx.toast('Demo profile loaded \u2014 it is a fully editable example.', 'success');
      } catch (err) {
        ctx.toast('Could not load demo profile: ' + err.message, 'error');
      }
    })());
  }

  container.querySelectorAll('#import-seg .seg-btn').forEach((b) => {
    b.addEventListener('click', () => {
      mode = b.dataset.mode;
      renderImportPanel();
    });
  });

  /* ================= profile editor ================= */

  function bindInputs(scope) {
    scope.querySelectorAll('[data-set]').forEach((input) => {
      input.addEventListener('input', () => {
        const path = input.dataset.set.split('.');
        let node = draft;
        for (let i = 0; i < path.length - 1; i++) node = node[path[i]];
        const key = path[path.length - 1];
        node[key] = input.value;
      });
    });
  }

  function field(label, path, value, placeholder) {
    return (
      '<div class="field">' +
      '<label class="field-label">' + e(label) + '</label>' +
      '<input type="text" data-set="' + path + '" value="' + e(value) + '" placeholder="' + e(placeholder || '') + '">' +
      '</div>'
    );
  }

  function renderEditor() {
    draft.basics = draft.basics || { links: [] };
    draft.basics.links = draft.basics.links || [];
    draft.skills = draft.skills || [];
    draft.experience = draft.experience || [];
    draft.education = draft.education || [];
    draft.projects = draft.projects || [];
    draft.certifications = draft.certifications || [];

    const b = draft.basics;

    /* --- basics + summary --- */
    let html =
      '<div class="card">' +
      '  <div class="card-head"><h2 class="card-title">Basics</h2></div>' +
      '  <div class="grid-2">' +
      field('Full name', 'basics.name', b.name, 'Aisha Verma') +
      field('Email', 'basics.email', b.email, 'you@email.com') +
      field('Phone', 'basics.phone', b.phone, '+1 555 010 0000') +
      field('Location', 'basics.location', b.location, 'City, State') +
      '  </div>' +
      '  <div class="field"><label class="field-label">Links</label><div id="links-list"></div>' +
      '  <button class="btn btn-outline btn-sm" id="add-link">+ Add link</button></div>' +
      '  <div class="field"><label class="field-label">Summary</label>' +
      '  <textarea data-set="summary" rows="4" placeholder="2\u20133 sentences on who you are and what you ship.">' + e(draft.summary || '') + '</textarea></div>' +
      '</div>';

    /* --- skills --- */
    html +=
      '<div class="card mt-8">' +
      '  <div class="card-head"><h2 class="card-title">Skills</h2><span class="card-hint">' + draft.skills.length + ' skills</span></div>' +
      '  <div class="chips" id="skills-list">' +
      draft.skills.map((s, i) => '<span class="chip">' + e(s) + '<button class="chip-x" data-skill="' + i + '" title="Remove">\u00D7</button></span>').join('') +
      (draft.skills.length ? '' : '<span class="tiny muted">No skills yet \u2014 add the first one below.</span>') +
      '  </div>' +
      '  <div class="chip-input mt-8">' +
      '    <input type="text" id="new-skill" placeholder="e.g. TypeScript">' +
      '    <button class="btn btn-outline btn-sm" id="add-skill">Add</button>' +
      '  </div>' +
      '</div>';

    /* --- experience --- */
    html +=
      '<div class="card mt-8">' +
      '  <div class="card-head"><h2 class="card-title">Experience</h2><span class="card-hint">' + draft.experience.length + ' roles</span></div>' +
      draft.experience.map((xp, i) => (
        '<div class="edit-card" style="margin-bottom:10px">' +
        '  <div class="row">' +
        '    <span class="badge badge-blue">Role ' + (i + 1) + '</span>' +
        '    <button class="btn btn-ghost btn-sm" data-del-exp="' + i + '">Remove role</button>' +
        '  </div>' +
        '  <div class="grid-2 mt-4">' +
        field('Job title', 'experience.' + i + '.role', xp.role, 'Senior Software Engineer') +
        field('Company', 'experience.' + i + '.company', xp.company, 'Acme Inc.') +
        field('Location', 'experience.' + i + '.location', xp.location, 'City, State') +
        '    <div class="grid-2" style="gap:8px">' +
        field('Start', 'experience.' + i + '.start', xp.start, 'Jan 2022') +
        field('End', 'experience.' + i + '.end', xp.end, 'Present') +
        '    </div>' +
        '  </div>' +
        '  <div class="field"><label class="field-label">Bullets</label><div id="bullets-' + i + '">' +
        (xp.bullets || []).map((bu, j) =>
          '<div class="chip-input" style="margin-bottom:6px">' +
          '<input type="text" data-set="experience.' + i + '.bullets.' + j + '.text" value="' + e(bu.text || '') + '" placeholder="Achieved X by doing Y, resulting in Z">' +
          '<button class="btn btn-outline btn-sm" data-del-bullet="' + i + ':' + j + '">\u00D7</button></div>'
        ).join('') +
        '  </div><button class="btn btn-outline btn-sm" data-add-bullet="' + i + '">+ Add bullet</button></div>' +
        '</div>'
      )).join('') +
      '  <button class="btn btn-outline btn-block" id="add-exp">+ Add experience</button>' +
      '</div>';

    /* --- education --- */
    html +=
      '<div class="card mt-8">' +
      '  <div class="card-head"><h2 class="card-title">Education</h2><span class="card-hint">' + draft.education.length + ' entries</span></div>' +
      draft.education.map((ed, i) => (
        '<div class="edit-card" style="margin-bottom:10px">' +
        '  <div class="row"><span class="badge badge-blue">School ' + (i + 1) + '</span>' +
        '  <button class="btn btn-ghost btn-sm" data-del-edu="' + i + '">Remove</button></div>' +
        '  <div class="grid-2 mt-4">' +
        field('School', 'education.' + i + '.school', ed.school, 'Georgia Tech') +
        field('Degree', 'education.' + i + '.degree', ed.degree, 'B.S.') +
        field('Field', 'education.' + i + '.field', ed.field, 'Computer Science') +
        '    <div class="grid-2" style="gap:8px">' +
        field('Start', 'education.' + i + '.start', ed.start, '2017') +
        field('End', 'education.' + i + '.end', ed.end, '2021') +
        '    </div>' +
        '  </div>' +
        '</div>'
      )).join('') +
      '  <button class="btn btn-outline btn-block" id="add-edu">+ Add education</button>' +
      '</div>';

    /* --- projects + certifications --- */
    html +=
      '<div class="card mt-8">' +
      '  <div class="card-head"><h2 class="card-title">Projects</h2><span class="card-hint">' + draft.projects.length + '</span></div>' +
      draft.projects.map((p, i) => (
        '<div class="edit-card" style="margin-bottom:10px">' +
        '<div class="row"><span class="badge badge-blue">Project ' + (i + 1) + '</span>' +
        '<button class="btn btn-ghost btn-sm" data-del-proj="' + i + '">Remove</button></div>' +
        field('Name', 'projects.' + i + '.name', p.name, 'OpenKitchen') +
        '<div class="field"><label class="field-label">Description</label>' +
        '<textarea data-set="projects.' + i + '.description" rows="2" placeholder="What it does and the stack you used.">' + e(p.description || '') + '</textarea></div>' +
        '</div>'
      )).join('') +
      '  <button class="btn btn-outline btn-block" id="add-proj">+ Add project</button>' +
      '</div>' +
      '<div class="card mt-8">' +
      '  <div class="card-head"><h2 class="card-title">Certifications</h2><span class="card-hint">' + draft.certifications.length + '</span></div>' +
      draft.certifications.map((c, i) => (
        '<div class="edit-card" style="margin-bottom:10px">' +
        '<div class="row"><span class="badge badge-blue">Cert ' + (i + 1) + '</span>' +
        '<button class="btn btn-ghost btn-sm" data-del-cert="' + i + '">Remove</button></div>' +
        field('Name', 'certifications.' + i + '.name', c.name, 'AWS Certified Developer') +
        '<div class="grid-2">' +
        field('Issuer', 'certifications.' + i + '.issuer', c.issuer, 'Amazon Web Services') +
        field('Year', 'certifications.' + i + '.year', c.year, '2023') +
        '</div></div>'
      )).join('') +
      '  <button class="btn btn-outline btn-block" id="add-cert">+ Add certification</button>' +
      '</div>';

    /* --- save --- */
    html +=
      '<button class="btn btn-primary btn-block mt-8" id="save-profile">Save profile</button>' +
      '<div class="hint" style="text-align:center">Saving updates every tab \u2014 tailor, ATS score, jobs fit and builder.</div>';

    editor.innerHTML = html;
    bindInputs(editor);

    /* links */
    renderLinks();
    editor.querySelector('#add-link').addEventListener('click', () => {
      draft.basics.links.push({ label: '', url: '' });
      renderLinks();
    });

    /* skills */
    editor.querySelector('#add-skill').addEventListener('click', () => addSkill());
    const skillInput = editor.querySelector('#new-skill');
    skillInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        addSkill();
      }
    });
    editor.querySelectorAll('[data-skill]').forEach((btn) => {
      btn.addEventListener('click', () => {
        draft.skills.splice(Number(btn.dataset.skill), 1);
        renderEditor();
      });
    });

    /* experience */
    editor.querySelector('#add-exp').addEventListener('click', () => {
      draft.experience.push({ id: ctx.uid('exp'), company: '', role: '', location: '', start: '', end: '', bullets: [] });
      renderEditor();
    });
    editor.querySelectorAll('[data-del-exp]').forEach((btn) => {
      btn.addEventListener('click', () => {
        draft.experience.splice(Number(btn.dataset.delExp), 1);
        renderEditor();
      });
    });
    editor.querySelectorAll('[data-add-bullet]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const i = Number(btn.dataset.addBullet);
        draft.experience[i].bullets = draft.experience[i].bullets || [];
        draft.experience[i].bullets.push({ id: ctx.uid('b'), text: '' });
        renderEditor();
      });
    });
    editor.querySelectorAll('[data-del-bullet]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const [i, j] = btn.dataset.delBullet.split(':').map(Number);
        draft.experience[i].bullets.splice(j, 1);
        renderEditor();
      });
    });

    /* education */
    editor.querySelector('#add-edu').addEventListener('click', () => {
      draft.education.push({ id: ctx.uid('edu'), school: '', degree: '', field: '', start: '', end: '' });
      renderEditor();
    });
    editor.querySelectorAll('[data-del-edu]').forEach((btn) => {
      btn.addEventListener('click', () => {
        draft.education.splice(Number(btn.dataset.delEdu), 1);
        renderEditor();
      });
    });

    /* projects */
    editor.querySelector('#add-proj').addEventListener('click', () => {
      draft.projects.push({ id: ctx.uid('proj'), name: '', description: '' });
      renderEditor();
    });
    editor.querySelectorAll('[data-del-proj]').forEach((btn) => {
      btn.addEventListener('click', () => {
        draft.projects.splice(Number(btn.dataset.delProj), 1);
        renderEditor();
      });
    });

    /* certifications */
    editor.querySelector('#add-cert').addEventListener('click', () => {
      draft.certifications.push({ id: ctx.uid('cert'), name: '', issuer: '', year: '' });
      renderEditor();
    });
    editor.querySelectorAll('[data-del-cert]').forEach((btn) => {
      btn.addEventListener('click', () => {
        draft.certifications.splice(Number(btn.dataset.delCert), 1);
        renderEditor();
      });
    });

    /* save */
    editor.querySelector('#save-profile').addEventListener('click', (ev) => {
      const btn = ev.currentTarget;
      ctx.setBusy(btn, (async () => {
        try {
          await ctx.sendMessage({ type: 'SAVE_PROFILE', profile: draft });
          await ctx.refresh();
          ctx.toast('Profile saved.', 'success');
        } catch (err) {
          ctx.toast('Save failed: ' + err.message, 'error');
        }
      })());
    });

    function addSkill() {
      const v = skillInput.value.trim();
      if (!v) {
        ctx.toast('Type a skill name first.', 'error');
        return;
      }
      if (draft.skills.some((s) => s.toLowerCase() === v.toLowerCase())) {
        ctx.toast('That skill is already in your list.', 'info');
        return;
      }
      draft.skills.push(v);
      renderEditor();
    }
  }

  function renderLinks() {
    const host = editor.querySelector('#links-list');
    host.innerHTML = (draft.basics.links || [])
      .map(
        (l, i) =>
          '<div class="chip-input" style="margin-bottom:6px">' +
          '<input type="text" data-set="basics.links.' + i + '.label" value="' + ctx.escapeHtml(l.label || '') + '" placeholder="Label (LinkedIn)">' +
          '<input type="text" data-set="basics.links.' + i + '.url" value="' + ctx.escapeHtml(l.url || '') + '" placeholder="URL">' +
          '<button class="btn btn-outline btn-sm" data-del-link="' + i + '">\u00D7</button>' +
          '</div>'
      )
      .join('');
    bindInputs(host);
    host.querySelectorAll('[data-del-link]').forEach((btn) => {
      btn.addEventListener('click', () => {
        draft.basics.links.splice(Number(btn.dataset.delLink), 1);
        renderLinks();
      });
    });
  }

  renderImportPanel();
  renderEditor();
}
