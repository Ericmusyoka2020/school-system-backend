require('dotenv').config();
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const { createClient } = require('@libsql/client');

const app = express();
const PORT = process.env.PORT || 3000;

const TURSO_DATABASE_URL = process.env.TURSO_DATABASE_URL || 'libsql://school-schooleric.aws-eu-central-1.turso.io';
const TURSO_AUTH_TOKEN = process.env.TURSO_AUTH_TOKEN;
const db = createClient({ url: TURSO_DATABASE_URL, authToken: TURSO_AUTH_TOKEN });

const jsonColumns = new Set(['available_years', 'custom_subjects', 'term_fees', 'excluded_categories', 'subjects', 'marks', 'subject_comments', 'subject_corrections', 'grade_rules', 'remarks', 'questions', 'answers', 'question_marking', 'student_ids']);
const timestampedTables = new Set(['classes', 'fee_payments', 'exams', 'announcements', 'other_payments', 'assignments']);

function parseRow(row) {
  if (!row) return row;
  const result = { ...row };
  for (const [key, value] of Object.entries(result)) {
    if (jsonColumns.has(key) && typeof value === 'string') {
      try { result[key] = JSON.parse(value); } catch { result[key] = value; }
    }
  }
  return result;
}

function sqlValue(value) {
  if (value === undefined) return null;
  if (typeof value === 'object' && value !== null) return JSON.stringify(value);
  if (typeof value === 'boolean') return value ? 1 : 0;
  return value;
}

function quoteIdentifier(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

class QueryBuilder {
  constructor(table) {
    this.table = table;
    this.action = 'select';
    this.selectColumns = '*';
    this.values = null;
    this.patches = null;
    this.filters = [];
    this.orders = [];
    this.limitValue = null;
    this.conflictColumns = null;
  }

  select(columns = '*') {
    if (['insert', 'upsert', 'update'].includes(this.action)) this.returning = true;
    else this.action = 'select';
    this.selectColumns = columns;
    return this;
  }
  insert(values) { this.action = 'insert'; this.values = values; return this; }
  update(patches) { this.action = 'update'; this.patches = patches; return this; }
  upsert(values, options = {}) { this.action = 'upsert'; this.values = values; this.conflictColumns = options.onConflict ? options.onConflict.split(',').map(v => v.trim()) : []; return this; }
  eq(column, value) { this.filters.push({ type: 'eq', column, value }); return this; }
  ilike(column, value) { this.filters.push({ type: 'ilike', column, value }); return this; }
  order(column, options = {}) { this.orders.push({ column, ascending: options.ascending !== false }); return this; }
  single() { this.limitValue = 1; return this; }

  whereSql(args) {
    if (!this.filters.length) return { sql: '', args };
    const parts = this.filters.map(filter => {
      if (filter.type === 'ilike') {
        args.push(String(filter.value).replace(/%/g, '')); return `LOWER(${quoteIdentifier(filter.column)}) = LOWER(?)`;
      }
      args.push(sqlValue(filter.value));
      return `${quoteIdentifier(filter.column)} = ?`;
    });
    return { sql: ` WHERE ${parts.join(' AND ')}`, args };
  }

  async execute() {
    try {
      const table = quoteIdentifier(this.table);
      if (this.action === 'select') {
        const args = [];
        let sql = `SELECT ${this.selectColumns === '*' ? '*' : this.selectColumns.split(',').map(v => quoteIdentifier(v.trim())).join(', ')} FROM ${table}`;
        const where = this.whereSql(args); sql += where.sql;
        if (this.orders.length) sql += ' ORDER BY ' + this.orders.map(o => `${quoteIdentifier(o.column)} ${o.ascending ? 'ASC' : 'DESC'}`).join(', ');
        if (this.limitValue) sql += ` LIMIT ${Number(this.limitValue)}`;
        const result = await db.execute({ sql, args });
        const rows = result.rows.map(parseRow);
        return this.limitValue ? { data: rows[0] || null, error: null } : { data: rows, error: null };
      }

      if (this.action === 'insert') {
        const insertedRows = [];
        for (const original of (Array.isArray(this.values) ? this.values : [this.values])) {
          const row = original.id || this.table === 'attendance' || this.table === 'exam_results'
            ? original
            : { id: crypto.randomUUID(), ...original };
          if (timestampedTables.has(this.table) && !row.created_at) row.created_at = new Date().toISOString();
          const keys = Object.keys(row).filter(k => row[k] !== undefined);
          const args = keys.map(k => sqlValue(row[k]));
          const sql = `INSERT INTO ${table} (${keys.map(quoteIdentifier).join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`;
          const insertResult = await db.execute({ sql, args });
          if (insertResult.rowsAffected !== undefined && insertResult.rowsAffected < 1) {
            throw new Error(`Insert failed for ${this.table}`);
          }
          if (row.id) {
            const lookup = await db.execute({ sql: `SELECT * FROM ${table} WHERE "id" = ? LIMIT 1`, args: [row.id] });
            if (lookup.rows[0]) insertedRows.push(parseRow(lookup.rows[0]));
          }
        }
        return this.limitValue ? { data: insertedRows[0] || null, error: null } : { data: insertedRows, error: null };
      }

      if (this.action === 'update') {
        const keys = Object.keys(this.patches).filter(k => this.patches[k] !== undefined);
        const args = keys.map(k => sqlValue(this.patches[k]));
        let sql = `UPDATE ${table} SET ${keys.map(k => `${quoteIdentifier(k)} = ?`).join(', ')}`;
        const where = this.whereSql(args); sql += where.sql;
        const updateResult = await db.execute({ sql, args });
        if (!this.returning) return { data: null, error: null };
        if (updateResult.rowsAffected === 0) return { data: null, error: null };
        const selectArgs = [];
        let selectSql = `SELECT ${this.selectColumns === '*' ? '*' : this.selectColumns.split(',').map(v => quoteIdentifier(v.trim())).join(', ')} FROM ${table}`;
        const selectWhere = this.whereSql(selectArgs);
        selectSql += selectWhere.sql;
        if (this.limitValue) selectSql += ` LIMIT ${Number(this.limitValue)}`;
        const selected = await db.execute({ sql: selectSql, args: selectArgs });
        const rows = selected.rows.map(parseRow);
        return { data: this.limitValue ? rows[0] || null : rows, error: null };
      }

      if (this.action === 'upsert') {
        const rows = Array.isArray(this.values) ? this.values : [this.values];
        for (const row of rows) {
          const keys = Object.keys(row).filter(k => row[k] !== undefined);
          const args = keys.map(k => sqlValue(row[k]));
          let sql = `INSERT INTO ${table} (${keys.map(quoteIdentifier).join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`;
          if (this.conflictColumns?.length) {
            const updateKeys = keys.filter(k => !this.conflictColumns.includes(k));
            if (updateKeys.length) {
              sql += ` ON CONFLICT (${this.conflictColumns.map(quoteIdentifier).join(', ')}) DO UPDATE SET ${updateKeys.map(k => `${quoteIdentifier(k)} = excluded.${quoteIdentifier(k)}`).join(', ')}`;
            } else {
              sql += ` ON CONFLICT (${this.conflictColumns.map(quoteIdentifier).join(', ')}) DO NOTHING`;
            }
          }
          await db.execute({ sql, args });
        }
        return { data: null, error: null };
      }
      return { data: null, error: null };
    } catch (error) {
      return { data: null, error: { message: error.message } };
    }
  }

  then(resolve, reject) { return this.execute().then(resolve, reject); }
}

const apiDb = { from: table => new QueryBuilder(table) };

async function initializeDatabase() {
  await db.batch([
    `CREATE TABLE IF NOT EXISTS school_settings (id INTEGER PRIMARY KEY, school_name TEXT, admin_username TEXT, admin_password TEXT, clerks_password TEXT, current_year INTEGER, available_years TEXT, custom_subjects TEXT, term_fees TEXT, updated_at TEXT)`,
    `CREATE TABLE IF NOT EXISTS classes (id TEXT PRIMARY KEY, name TEXT, teacher_name TEXT, class_password TEXT, created_at TEXT)`,
    `CREATE TABLE IF NOT EXISTS students (id TEXT PRIMARY KEY, adm_no TEXT UNIQUE, full_name TEXT, class_id TEXT, guardian_name TEXT, guardian_id_no TEXT, guardian_phone TEXT, guardian_password TEXT, guardian_account_created INTEGER DEFAULT 0, excluded_categories TEXT, subjects TEXT, enrolled_date TEXT)`,
    `CREATE TABLE IF NOT EXISTS attendance (student_id TEXT, class_id TEXT, academic_year INTEGER, attendance_date TEXT, status TEXT, PRIMARY KEY(student_id, attendance_date))`,
    `CREATE TABLE IF NOT EXISTS fee_payments (id TEXT PRIMARY KEY, student_id TEXT, class_id TEXT, other_payment_id TEXT, academic_year INTEGER, term INTEGER, category TEXT, other_reason TEXT, amount REAL, payment_date TEXT, reference_code TEXT, reversed INTEGER DEFAULT 0, reversal_reason TEXT, reversed_at TEXT, reversed_by TEXT, created_at TEXT, updated_at TEXT)`,
    `CREATE TABLE IF NOT EXISTS exams (id TEXT PRIMARY KEY, class_id TEXT, academic_year INTEGER, exam_name TEXT, term INTEGER, exam_date TEXT, grade_rules TEXT, remarks TEXT, created_at TEXT)`,
    `CREATE TABLE IF NOT EXISTS exam_results (exam_id TEXT, student_id TEXT, marks TEXT, subject_comments TEXT, subject_corrections TEXT, total_marks REAL, average_marks REAL, performance_level TEXT, teacher_comment TEXT, position INTEGER, PRIMARY KEY(exam_id, student_id))`,
    `CREATE TABLE IF NOT EXISTS announcements (id TEXT PRIMARY KEY, title TEXT, message TEXT, target_scope TEXT, target_class_id TEXT, target_student_id TEXT, sender_role TEXT, is_fee_reminder INTEGER DEFAULT 0, created_at TEXT)`,
    `CREATE TABLE IF NOT EXISTS other_payments (id TEXT PRIMARY KEY, student_id TEXT, class_id TEXT, academic_year INTEGER, category TEXT, reason TEXT, amount REAL, balance REAL DEFAULT 0, witness_name TEXT, recorder_name TEXT, recorder_role TEXT, payment_status TEXT DEFAULT 'Unpaid', recorded_date TEXT, payment_date TEXT, created_at TEXT)`,
    `CREATE TABLE IF NOT EXISTS assignments (id TEXT PRIMARY KEY, class_id TEXT, subject TEXT, title TEXT, instructions TEXT, questions TEXT, student_ids TEXT, duration_minutes INTEGER, opens_at TEXT, due_at TEXT, created_by TEXT, created_at TEXT)`,
    `CREATE TABLE IF NOT EXISTS assignment_answers (id TEXT PRIMARY KEY, assignment_id TEXT, student_id TEXT, answers TEXT, opened_at TEXT, submitted_at TEXT, marks REAL, feedback TEXT, question_marking TEXT, graded_at TEXT, UNIQUE(assignment_id, student_id))`,
    `CREATE TABLE IF NOT EXISTS student_term_fees (student_id TEXT, academic_year INTEGER, term INTEGER, due_amount REAL NOT NULL, updated_at TEXT, PRIMARY KEY(student_id, academic_year, term))`,
    `CREATE TABLE IF NOT EXISTS term_grade_rules (class_id TEXT, academic_year INTEGER, term INTEGER, grade_rules TEXT NOT NULL, updated_at TEXT, PRIMARY KEY(class_id, academic_year, term))`,
    `CREATE INDEX IF NOT EXISTS idx_attendance_date_class ON attendance(attendance_date, class_id)`,
    `CREATE INDEX IF NOT EXISTS idx_attendance_student_status ON attendance(student_id, status)`,
    `CREATE INDEX IF NOT EXISTS idx_students_class_adm ON students(class_id, adm_no)`,
    `CREATE INDEX IF NOT EXISTS idx_fee_payments_year_class ON fee_payments(academic_year, class_id)`,
    `CREATE INDEX IF NOT EXISTS idx_fee_payments_student_date ON fee_payments(student_id, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_other_payments_student_class ON other_payments(student_id, class_id)`,
    `CREATE INDEX IF NOT EXISTS idx_exams_class_year ON exams(class_id, academic_year)`,
    `CREATE INDEX IF NOT EXISTS idx_exams_class_term ON exams(class_id, academic_year, term)`,
    `CREATE INDEX IF NOT EXISTS idx_announcements_scope_date ON announcements(target_scope, created_at)`
  ].map(sql => ({ sql, args: [] })));

  const examResultColumns = await db.execute('PRAGMA table_info(exam_results)');
  if (examResultColumns.rows.every(column => column.name !== 'subject_corrections')) {
    await db.execute('ALTER TABLE exam_results ADD COLUMN subject_corrections TEXT');
  }
  const feePaymentColumns = await db.execute('PRAGMA table_info(fee_payments)');
  for (const [name, definition] of [['other_payment_id','TEXT'],['reversed','INTEGER DEFAULT 0'],['reversal_reason','TEXT'],['reversed_at','TEXT'],['reversed_by','TEXT'],['updated_at','TEXT']]) {
    if (feePaymentColumns.rows.every(column => column.name !== name)) await db.execute(`ALTER TABLE fee_payments ADD COLUMN ${name} ${definition}`);
  }

  const otherPaymentColumns = await db.execute('PRAGMA table_info(other_payments)');
  if (otherPaymentColumns.rows.every(column => column.name !== 'academic_year')) {
    await db.execute('ALTER TABLE other_payments ADD COLUMN academic_year INTEGER');
  }

  const answerColumns = await db.execute('PRAGMA table_info(assignment_answers)');
  if (answerColumns.rows.every(column => column.name !== 'question_marking')) {
    await db.execute('ALTER TABLE assignment_answers ADD COLUMN question_marking TEXT');
  }
  await db.execute({ sql: `UPDATE attendance SET status = 'Absent' WHERE status = 'Late'`, args: [] });

  await db.execute({ sql: `UPDATE school_settings SET school_name = 'StackCrafts Studio School System' WHERE id = 1 AND (school_name IS NULL OR school_name = '' OR school_name = 'Estate High School')`, args: [] });
  const settings = await db.execute('SELECT id FROM school_settings WHERE id = 1');
  if (!settings.rows.length) {
    await db.execute({
      sql: `INSERT INTO school_settings (id, school_name, admin_username, admin_password, clerks_password, current_year, available_years, custom_subjects, term_fees, updated_at) VALUES (1, 'StackCrafts Studio School System', 'admin', 'main', 'clerks', 2026, ?, ?, ?, ?)`,
      args: [JSON.stringify([2026]), JSON.stringify(['Mathematics', 'English', 'Kiswahili', 'Biology', 'Chemistry', 'Physics']), JSON.stringify({ 'Tuition/MD': 0, Lunch: 0, Transport: 0 }), new Date().toISOString()] 
    });
  }
}

let initialization = initializeDatabase();
let stateCache = null;
let stateCacheAt = 0;
let stateRevision = 0;

app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));
app.use(express.json());
app.use((req, res, next) => {
  if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method)) {
    res.on('finish', () => {
      if (res.statusCode < 400) {
        stateRevision++;
        stateCache = null;
        stateCacheAt = 0;
      }
    });
  }
  next();
});
app.use(async (req, res, next) => {
  try {
    await initialization;
    next();
  } catch (error) {
    res.status(503).json({ error: `Database initialization failed: ${error.message}` });
  }
});

app.get('/api/health', (req, res) => {
  res.json({ ok: true, school: 'StackCrafts Studio School System', mode: 'api', timestamp: new Date().toISOString() });
});

app.get('/api', (req, res) => {
  res.json({ ok: true, message: 'StackCrafts Studio School System API', mode: 'api', timestamp: new Date().toISOString() });
});

async function logAdminAudit(title, message, senderRole = 'Clerks Office') {
  await apiDb.from('announcements').insert([{
    title,
    message,
    target_scope: 'ADMIN_LOG',
    sender_role: senderRole,
    is_fee_reminder: false
  }]);
}

async function getFullState() {
  await initialization;
  if (stateCache && Date.now() - stateCacheAt < 3000) return stateCache;
  const revision = stateRevision;
  const [settingsRes, classesRes, studentsRes, attRes, payRes, examsRes, resultsRes, annRes, otherPayRes, assignmentRes, answerRes, termGradeRulesRes] =
    await Promise.all([
      apiDb.from('school_settings').select('*').eq('id', 1).single(),
      apiDb.from('classes').select('*').order('name'),
      apiDb.from('students').select('*').order('adm_no'),
      apiDb.from('attendance').select('*').order('attendance_date', { ascending: false }),
      apiDb.from('fee_payments').select('*').order('created_at', { ascending: false }),
      apiDb.from('exams').select('*').order('created_at', { ascending: false }),
      apiDb.from('exam_results').select('*'),
      apiDb.from('announcements').select('*').order('created_at', { ascending: false }),
      apiDb.from('other_payments').select('*').order('created_at', { ascending: false }),
      apiDb.from('assignments').select('*').order('created_at', { ascending: false }),
      apiDb.from('assignment_answers').select('*'),
      apiDb.from('term_grade_rules').select('*')
    ]);

  const firstErr = [settingsRes, classesRes, studentsRes, attRes, payRes, examsRes, resultsRes, annRes, otherPayRes, assignmentRes, answerRes, termGradeRulesRes].find(r => r.error);
  if (firstErr) throw new Error(firstErr.error.message);

  const settings = settingsRes.data ? { ...settingsRes.data } : null;
  if (settings) {
    delete settings.admin_password;
    settings.school_name = settings.school_name || 'StackCrafts Studio School System';
  }

  const state = {
    settings,
    classes: classesRes.data || [],
    students: studentsRes.data || [],
    attendance: attRes.data || [],
    payments: payRes.data || [],
    exams: examsRes.data || [],
    examResults: resultsRes.data || [],
    announcements: annRes.data || [],
    otherPayments: otherPayRes.data || [],
    assignments: assignmentRes.data || [],
    assignmentAnswers: answerRes.data || [],
    termGradeRules: termGradeRulesRes.data || []
  };
  if (revision === stateRevision) {
    stateCache = state;
    stateCacheAt = Date.now();
  }
  return state;
}

app.get('/api/state', async (req, res) => {
  try {
    const data = await getFullState();
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------- AUTHENTICATION ----------------
app.post('/api/auth/admin', async (req, res) => {
  try {
    const { username, password } = req.body;
    const { data, error } = await apiDb.from('school_settings').select('*').eq('id', 1).single();
    if (error) throw error;
    if ((username || '').trim() !== (data.admin_username || 'admin').trim() ||
        (password || '').trim() !== (data.admin_password || 'main').trim()) {
      return res.status(401).json({ error: 'Invalid admin username or password' });
    }
    res.json({ ok: true, role: 'admin', schoolName: data.school_name || 'StackCrafts Studio School System' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/clerks', async (req, res) => {
  try {
    const { password } = req.body;
    const { data, error } = await apiDb.from('school_settings').select('clerks_password, school_name').eq('id', 1).single();
    if (error) throw error;
    if ((password || '').trim() !== (data.clerks_password || '').trim()) {
      return res.status(401).json({ error: 'Invalid Clerks portal password' });
    }
    res.json({ ok: true, role: 'clerks', schoolName: data.school_name || 'StackCrafts Studio School System' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/class', async (req, res) => {
  try {
    const { classId, password } = req.body;
    const { data, error } = await apiDb.from('classes').select('*').eq('id', classId).single();
    if (error || !data) return res.status(401).json({ error: 'Class/Grade not found' });
    if ((password || '').trim() !== (data.class_password || '').trim()) {
      return res.status(401).json({ error: 'Invalid class portal password' });
    }
    res.json({ ok: true, role: 'class', class: data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/guardian/verify-and-register', async (req, res) => {
  try {
    const { guardian_id_no, guardian_phone, adm_no, full_name, new_password, confirm_password } = req.body;
    if (!guardian_id_no || !guardian_phone || !adm_no || !full_name || !new_password) {
      return res.status(400).json({ error: 'All fields including password are required' });
    }
    if (new_password.length < 4) {
      return res.status(400).json({ error: 'Password must be at least 4 characters' });
    }
    if (confirm_password !== undefined && confirm_password !== new_password) {
      return res.status(400).json({ error: 'Passwords do not match' });
    }

    const { data: student, error } = await apiDb
      .from('students')
      .select('*')
      .ilike('adm_no', adm_no.trim())
      .single();

    if (error || !student) return res.status(404).json({ error: 'Student admission number not found' });

    const phoneClean = s => (s || '').replace(/\s+/g, '');
    const enteredName = full_name.trim().toLowerCase();
    const storedName = student.full_name.trim().toLowerCase();
    const nameMatches = storedName.includes(enteredName) || enteredName.split(/\s+/).every(part => storedName.includes(part));
    const ok =
      enteredName && nameMatches &&
      student.guardian_id_no.trim().toLowerCase() === guardian_id_no.trim().toLowerCase() &&
      phoneClean(student.guardian_phone) === phoneClean(guardian_phone);

    if (!ok) {
      return res.status(401).json({
        error: 'Details do not match StackCrafts Studio School System records. Check Parent ID, Phone, Student Name, and Admission No.'
      });
    }

    const { data: updated, error: updErr } = await apiDb
      .from('students')
      .update({ guardian_password: new_password.trim(), guardian_account_created: true })
      .eq('id', student.id)
      .select()
      .single();

    if (updErr) throw updErr;
    res.json({ ok: true, student: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/guardian/login', async (req, res) => {
  try {
    const { adm_no, password } = req.body;
    const { data: student, error } = await apiDb
      .from('students')
      .select('*')
      .ilike('adm_no', (adm_no || '').trim())
      .single();

    if (error || !student) return res.status(404).json({ error: 'Admission number not found' });
    if (!student.guardian_account_created || !student.guardian_password) {
      return res.status(403).json({ error: 'Account password not created yet. Verify details first.' });
    }
    if (student.guardian_password !== (password || '').trim()) {
      return res.status(401).json({ error: 'Incorrect password' });
    }
    res.json({ ok: true, student });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------- ADMIN ACTIONS ----------------
app.post('/api/admin/passwords', async (req, res) => {
  try {
    const { clerks_password, school_name } = req.body;
    const patch = { updated_at: new Date().toISOString() };
    if (clerks_password) patch.clerks_password = clerks_password.trim();
    if (school_name) patch.school_name = school_name.trim();
    const { error } = await apiDb.from('school_settings').update(patch).eq('id', 1);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/classes', async (req, res) => {
  try {
    const { name, teacher_name, class_password } = req.body;
    const { data, error } = await apiDb
      .from('classes')
      .insert([{ name: name.trim(), teacher_name: teacher_name.trim(), class_password: class_password.trim() }])
      .select()
      .single();
    if (error) throw error;
    res.json({ ok: true, class: data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Edit Grade/Class Name, Teacher, and Password (without changing grade by +1)
app.patch('/api/admin/classes/:id/password', async (req, res) => {
  try {
    const { name, class_password, teacher_name } = req.body;
    const patch = {};
    if (name && name.trim()) patch.name = name.trim();
    if (class_password && class_password.trim()) patch.class_password = class_password.trim();
    if (teacher_name && teacher_name.trim()) patch.teacher_name = teacher_name.trim();
    const { error } = await apiDb.from('classes').update(patch).eq('id', req.params.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Start New Academic Year with 3 Terms (does NOT increment grade by +1)
app.post('/api/admin/graduate', async (req, res) => {
  try {
    const newYear = Number(req.body.new_year);
    if (!newYear || newYear < 2020 || newYear > 2100) {
      return res.status(400).json({ error: 'Enter a valid academic year (e.g. 2027)' });
    }

    const { data: settings } = await apiDb.from('school_settings').select('*').eq('id', 1).single();
    const yearsSet = new Set(Array.isArray(settings?.available_years) ? settings.available_years : [2026]);
    yearsSet.add(newYear);
    const sortedYears = [...yearsSet].sort((a, b) => a - b);

    await apiDb
      .from('school_settings')
      .update({
        current_year: newYear,
        available_years: sortedYears,
        updated_at: new Date().toISOString()
      })
      .eq('id', 1);

    await logAdminAudit(
      `Academic Year ${newYear} Initialized (3 Terms)`,
      `Academic year ${newYear} is now active with Term 1, Term 2, and Term 3 ready for fee, attendance, and exam records. Existing grade names were kept unchanged.`,
      'Administration'
    );

    res.json({ ok: true, newYear, availableYears: sortedYears });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------- CLASS PORTAL ACTIONS ----------------
app.post('/api/class/subjects', async (req, res) => {
  try {
    const name = (req.body.subject_name || '').trim();
    if (!name) return res.status(400).json({ error: 'Subject name is required' });
    const { data: settings, error } = await apiDb.from('school_settings').select('custom_subjects').eq('id', 1).single();
    if (error) throw error;
    const list = Array.isArray(settings.custom_subjects) ? [...settings.custom_subjects] : [];
    if (!list.some(s => s.toLowerCase() === name.toLowerCase())) {
      list.push(name);
      await apiDb.from('school_settings').update({ custom_subjects: list }).eq('id', 1);
    }
    res.json({ ok: true, custom_subjects: list });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/class/subjects/:classId', async (req, res) => {
  try {
    const oldName = (req.body.old_name || '').trim();
    const newName = (req.body.new_name || '').trim();
    const classId = req.params.classId;
    if (!oldName || !newName || !classId) return res.status(400).json({ error: 'Class, old subject, and new subject names are required' });
    const settings = await apiDb.from('school_settings').select('custom_subjects').eq('id', 1).single();
    if (settings.error) throw settings.error;
    const list = Array.isArray(settings.data?.custom_subjects) ? settings.data.custom_subjects : [];
    if (!list.some(subject => subject.toLowerCase() === newName.toLowerCase())) {
      await apiDb.from('school_settings').update({ custom_subjects: [...list, newName] }).eq('id', 1);
    }

    const students = await apiDb.from('students').select('*').eq('class_id', classId);
    if (students.error) throw students.error;
    for (const student of students.data || []) {
      if (Array.isArray(student.subjects) && student.subjects.includes(oldName)) {
        const { error } = await apiDb.from('students').update({ subjects: student.subjects.map(subject => subject === oldName ? newName : subject) }).eq('id', student.id);
        if (error) throw error;
      }
    }
    res.json({ ok: true, class_id: classId, custom_subjects: [...new Set([...list, newName])] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/class/subjects/:classId/:name', async (req, res) => {
  try {
    const classId = req.params.classId;
    const name = decodeURIComponent(req.params.name).trim();
    const students = await apiDb.from('students').select('*').eq('class_id', classId);
    if (students.error) throw students.error;
    for (const student of students.data || []) {
      if (Array.isArray(student.subjects) && student.subjects.includes(name)) {
        const { error } = await apiDb.from('students').update({ subjects: student.subjects.filter(subject => subject !== name) }).eq('id', student.id);
        if (error) throw error;
      }
    }
    res.json({ ok: true, class_id: classId, removed_subject: name });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/class/students', async (req, res) => {
  try {
    const { adm_no, full_name, class_id, guardian_name, guardian_id_no, guardian_phone } = req.body;
    const admissionNumber = (adm_no || '').trim().toUpperCase();
    if (!admissionNumber || !full_name?.trim() || !class_id) {
      return res.status(400).json({ error: 'Admission number, student name, and class are required' });
    }
    const duplicate = await apiDb.from('students').select('id').ilike('adm_no', admissionNumber).single();
    if (duplicate.data) return res.status(409).json({ error: 'This admission number is already assigned to another student' });
    const { data, error } = await apiDb
      .from('students')
      .insert([{
        adm_no: admissionNumber,
        full_name: full_name.trim(),
        class_id,
        guardian_name: guardian_name.trim(),
        guardian_id_no: guardian_id_no.trim(),
        guardian_phone: guardian_phone.trim()
      }])
      .select()
      .single();
    if (error) {
      if (/unique|constraint/i.test(error.message || '')) {
        return res.status(409).json({ error: 'This admission number is already assigned to another student' });
      }
      throw error;
    }
    if (!data) return res.status(500).json({ error: 'Student could not be saved. Please try again.' });
    res.json({ ok: true, student: data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/class/students/:id', async (req, res) => {
  try {
    const { adm_no, full_name, guardian_name, guardian_id_no, guardian_phone } = req.body;
    const admissionNumber = String(adm_no || '').trim().toUpperCase();
    const studentName = String(full_name || '').trim();
    const guardianName = String(guardian_name || '').trim();
    const guardianId = String(guardian_id_no || '').trim();
    const guardianPhone = String(guardian_phone || '').trim();
    if (!admissionNumber || !studentName || !guardianName || !guardianId || !guardianPhone) {
      return res.status(400).json({ error: 'Admission number, student name, and all parent/guardian details are required' });
    }
    const duplicate = await apiDb.from('students').select('id').ilike('adm_no', admissionNumber).single();
    if (duplicate.data && duplicate.data.id !== req.params.id) {
      return res.status(409).json({ error: 'This admission number is already assigned to another student' });
    }
    const { data, error } = await apiDb
      .from('students')
      .update({
        adm_no: admissionNumber,
        full_name: studentName,
        guardian_name: guardianName,
        guardian_id_no: guardianId,
        guardian_phone: guardianPhone
      })
      .eq('id', req.params.id)
      .select()
      .single();
    if (error) {
      if (/unique|constraint/i.test(error.message || '')) {
        return res.status(409).json({ error: 'This admission number is already assigned to another student' });
      }
      throw error;
    }
    if (!data) return res.status(404).json({ error: 'Student not found or no details were updated' });
    res.json({ ok: true, student: data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/class/students/:id/subjects', async (req, res) => {
  try {
    const { subjects } = req.body;
    const { error } = await apiDb.from('students').update({ subjects }).eq('id', req.params.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/class/attendance', async (req, res) => {
  try {
    const records = req.body.records;
    if (!Array.isArray(records)) return res.status(400).json({ error: 'Attendance records are required' });
    if (records.some(record => !['Present', 'Absent'].includes(record.status))) {
      return res.status(400).json({ error: 'Attendance status must be Present or Absent' });
    }
    const enriched = records.map(r => ({
      ...r,
      academic_year: Number(r.academic_year || new Date(r.attendance_date).getFullYear())
    }));
    const { error } = await apiDb
      .from('attendance')
      .upsert(enriched, { onConflict: 'student_id,attendance_date' });
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/class/exams', async (req, res) => {
  try {
    const { class_id, exam_name, term, exam_date, academic_year } = req.body;
    const { data, error } = await apiDb
      .from('exams')
      .insert([{
        class_id,
        academic_year: Number(academic_year || 2026),
        exam_name: exam_name.trim(),
        term: Number(term),
        exam_date
      }])
      .select()
      .single();
    if (error) throw error;
    res.json({ ok: true, exam: data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/class/exam-results', async (req, res) => {
  try {
    const { results } = req.body;
    const { error } = await apiDb
      .from('exam_results')
      .upsert(results, { onConflict: 'exam_id,student_id' });
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/class/term-grade-rules', async (req, res) => {
  try {
    const { class_id, academic_year, term, grade_rules } = req.body;
    const year = Number(academic_year);
    const termNumber = Number(term);
    if (!class_id || !Number.isInteger(year) || !Number.isInteger(termNumber) || termNumber < 1 || termNumber > 3) {
      return res.status(400).json({ error: 'Class, academic year, and term 1-3 are required' });
    }
    if (!grade_rules || typeof grade_rules !== 'object' || Array.isArray(grade_rules) || !Object.keys(grade_rules).length) {
      return res.status(400).json({ error: 'At least one grade rule is required' });
    }
    const grades = Object.entries(grade_rules).map(([grade, minimum]) => ({ grade: grade.trim(), minimum: Number(minimum) }));
    if (grades.some(item => !item.grade || !Number.isFinite(item.minimum) || item.minimum < 0 || item.minimum > 100)) {
      return res.status(400).json({ error: 'Grade thresholds must be between 0 and 100' });
    }
    grades.sort((left, right) => right.minimum - left.minimum);
    const gradeFor = average => grades.find(item => average >= item.minimum)?.grade || grades[grades.length - 1].grade;

    const exams = await apiDb.from('exams').select('id').eq('class_id', class_id).eq('academic_year', year).eq('term', termNumber);
    if (exams.error) throw exams.error;
    const resultSets = await Promise.all((exams.data || []).map(exam => apiDb.from('exam_results').select('*').eq('exam_id', exam.id)));
    const resultError = resultSets.find(result => result.error);
    if (resultError) throw resultError.error;

    const now = new Date().toISOString();
    const statements = [{
      sql: `INSERT INTO term_grade_rules (class_id, academic_year, term, grade_rules, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(class_id, academic_year, term) DO UPDATE SET grade_rules = excluded.grade_rules, updated_at = excluded.updated_at`,
      args: [class_id, year, termNumber, JSON.stringify(grade_rules), now]
    }];
    let updatedResults = 0;
    for (let index = 0; index < resultSets.length; index++) {
      const examId = exams.data[index].id;
      for (const result of resultSets[index].data || []) {
        statements.push({
          sql: `UPDATE exam_results SET performance_level = ? WHERE exam_id = ? AND student_id = ?`,
          args: [gradeFor(Number(result.average_marks || 0)), examId, result.student_id]
        });
        updatedResults++;
      }
    }
    await db.batch(statements);
    res.json({ ok: true, updated_results: updatedResults });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------- CLERKS PORTAL ACTIONS ----------------
app.post('/api/clerks/other-payments', async (req, res) => {
  try {
    const { student_id, class_id, academic_year, category, reason, amount, balance, witness_name, recorder_name, recorder_role } = req.body;
    if (!student_id || !category || !reason || !Number(amount)) return res.status(400).json({ error: 'Student, category, reason, and amount are required' });
    const { data, error } = await apiDb.from('other_payments').insert([{
      student_id,
      class_id,
      academic_year: Number(academic_year || new Date().getFullYear()),
      category,
      reason: reason.trim(),
      amount: Number(amount),
      balance: Math.max(0, Number(balance || amount)),
      witness_name: (witness_name || '').trim(),
      recorder_name: (recorder_name || '').trim(),
      recorder_role: (recorder_role || '').trim(),
      payment_status: 'Unpaid',
      recorded_date: new Date().toISOString(),
      created_at: new Date().toISOString()
    }]).select().single();
    if (error) throw error;
    res.json({ ok: true, payment: data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/clerks/other-payments/:id/pay', async (req, res) => {
  try {
    const { amount, payment_date, reference_code, academic_year, term } = req.body;
    const result = await apiDb.from('other_payments').select('*').eq('id', req.params.id).single();
    if (result.error || !result.data) return res.status(404).json({ error: 'Payment record not found' });
    const paid = Math.max(0, Number(amount || 0));
    if (!paid || paid > Number(result.data.balance)) return res.status(400).json({ error: 'Enter an amount greater than zero and no more than the bill balance' });
    const balance = Math.max(0, Number(result.data.balance) - paid);
    const now = new Date().toISOString();
    const paidAt = payment_date || now;
    const { error } = await apiDb.from('other_payments').update({
      balance,
      payment_status: balance === 0 ? 'Paid' : 'Partially Paid',
      payment_date: paidAt
    }).eq('id', req.params.id);
    if (error) throw error;

    const reason = `${result.data.category}: ${result.data.reason}`;
    const { data: payment, error: paymentError } = await apiDb.from('fee_payments').insert([{
      id: crypto.randomUUID(),
      student_id: result.data.student_id,
      class_id: result.data.class_id,
      other_payment_id: result.data.id,
      academic_year: Number(result.data.academic_year || academic_year || new Date(paidAt).getFullYear()),
      term: Number(term || 0),
      category: 'Non-Fee Payment',
      other_reason: reason,
      amount: paid,
      payment_date: paidAt,
      reference_code: (reference_code || '').trim() || null,
      created_at: now
    }]).select().single();
    if (paymentError) throw paymentError;
    res.json({ ok: true, balance, payment });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/class/assignments', async (req, res) => {
  try {
    const { class_id, subject, title, instructions, questions, student_ids, duration_minutes, opens_at, due_at, created_by } = req.body;
    if (!class_id || !subject || !title || !Array.isArray(questions) || !questions.length) {
      return res.status(400).json({ error: 'Class, subject, title, and questions are required' });
    }
    const { data, error } = await apiDb.from('assignments').insert([{
      class_id,
      subject: subject.trim(),
      title: title.trim(),
      instructions: (instructions || '').trim(),
      questions,
      student_ids: Array.isArray(student_ids) ? student_ids : [],
      duration_minutes: Number(duration_minutes || 0),
      opens_at: opens_at || null,
      due_at: due_at || null,
      created_by: (created_by || '').trim(),
      created_at: new Date().toISOString()
    }]).select().single();
    if (error) throw error;
    res.json({ ok: true, assignment: data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/assignments/open', async (req, res) => {
  try {
    const { assignment_id, student_id } = req.body;
    const existing = await apiDb.from('assignment_answers').select('*').eq('assignment_id', assignment_id).eq('student_id', student_id).single();
    if (existing.data) {
      if (!existing.data.opened_at) await apiDb.from('assignment_answers').update({ opened_at: new Date().toISOString() }).eq('assignment_id', assignment_id).eq('student_id', student_id);
    } else {
      await apiDb.from('assignment_answers').insert([{ id: crypto.randomUUID(), assignment_id, student_id, answers: {}, opened_at: new Date().toISOString(), submitted_at: null }]);
    }
    res.json({ ok: true, opened_at: existing.data?.opened_at || new Date().toISOString() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/assignments/submit', async (req, res) => {
  try {
    const { assignment_id, student_id, answers } = req.body;
    const existing = await apiDb.from('assignment_answers').select('*').eq('assignment_id', assignment_id).eq('student_id', student_id).single();
    if (existing.data?.submitted_at) return res.status(409).json({ error: 'Answers have already been submitted and cannot be changed' });
    const now = new Date().toISOString();
    await apiDb.from('assignment_answers').upsert([{
      id: crypto.randomUUID(), assignment_id, student_id, answers: answers || {}, opened_at: now, submitted_at: now
    }], { onConflict: 'assignment_id,student_id' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/assignments/:id/grade', async (req, res) => {
  try {
    const { student_id, marks, feedback, question_marking } = req.body;
    const { error } = await apiDb.from('assignment_answers').update({
      marks: Number(marks || 0), feedback: (feedback || '').trim(), question_marking: question_marking || {}, graded_at: new Date().toISOString()
    }).eq('assignment_id', req.params.id).eq('student_id', student_id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/clerks/fee-structure', async (req, res) => {
  try {
    const { term_fees, change_summary } = req.body;
    const { error } = await apiDb
      .from('school_settings')
      .update({ term_fees, updated_at: new Date().toISOString() })
      .eq('id', 1);
    if (error) throw error;

    await logAdminAudit(
      'Clerks Updated Term Fee Structure',
      change_summary || `Clerks updated term fee items: ${Object.entries(term_fees).map(([k, v]) => `${k}: KES ${Number(v).toLocaleString()}`).join(', ')}`
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/clerks/payments', async (req, res) => {
  try {
    const { student_id, class_id, academic_year, term, category, other_reason, amount, payment_date, reference_code } = req.body;
    const { data, error } = await apiDb
      .from('fee_payments')
      .insert([{
        student_id,
        class_id,
        academic_year: Number(academic_year || 2026),
        term: Number(term),
        category,
        other_reason: category === 'Other' ? (other_reason || '').trim() : null,
        amount: Number(amount),
        payment_date,
        reference_code: (reference_code || '').trim() || null,
        created_at: new Date().toISOString()
      }])
      .select()
      .single();
    if (error) throw error;
    res.json({ ok: true, payment: data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/clerks/payments/:id/amount', async (req, res) => {
  try {
    const newAmount = Number(req.body.amount);
    if (!Number.isFinite(newAmount) || newAmount <= 0) {
      return res.status(400).json({ error: 'Payment amount must be greater than zero' });
    }
    const existing = await apiDb.from('fee_payments').select('*').eq('id', req.params.id).single();
    if (existing.error || !existing.data) return res.status(404).json({ error: 'Payment record not found' });
    if (Number(existing.data.reversed || 0) === 1) return res.status(409).json({ error: 'Historical reversed payments cannot be edited' });

    const oldAmount = Number(existing.data.amount || 0);
    const updatedAt = new Date().toISOString();
    const statements = [{
      sql: `UPDATE fee_payments SET amount = ?, updated_at = ? WHERE id = ?`,
      args: [newAmount, updatedAt, req.params.id]
    }];
    let updatedBillBalance;
    let updatedBillStatus;
    if (existing.data.category === 'Non-Fee Payment' && existing.data.other_payment_id) {
      const bill = await apiDb.from('other_payments').select('*').eq('id', existing.data.other_payment_id).single();
      if (bill.error) throw bill.error;
      if (bill.data) {
        updatedBillBalance = Math.min(
          Number(bill.data.amount || 0),
          Math.max(0, Number(bill.data.balance || 0) + oldAmount - newAmount)
        );
        updatedBillStatus = updatedBillBalance === 0 ? 'Paid' : updatedBillBalance >= Number(bill.data.amount || 0) ? 'Unpaid' : 'Partially Paid';
        statements.push({
          sql: `UPDATE other_payments SET balance = ?, payment_status = ? WHERE id = ?`,
          args: [updatedBillBalance, updatedBillStatus, bill.data.id]
        });
      }
    }
    await db.batch(statements);

    const student = await apiDb.from('students').select('full_name, adm_no').eq('id', existing.data.student_id).single();
    const studentLabel = student.data ? `${student.data.full_name} (${student.data.adm_no})` : existing.data.student_id;
    const reason = existing.data.other_reason || existing.data.category;
    await logAdminAudit(
      `Clerks Edited Payment — ${student.data?.adm_no || existing.data.student_id}`,
      `${studentLabel}: ${reason}, Term ${existing.data.term || '-'} ${existing.data.academic_year || ''}, changed from KES ${oldAmount.toLocaleString()} to KES ${newAmount.toLocaleString()}.`
    );
    res.json({ ok: true, payment: { ...existing.data, amount: newAmount, updated_at: updatedAt }, bill_balance: updatedBillBalance, bill_status: updatedBillStatus });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/clerks/students/:id/exclusions', async (req, res) => {
  try {
    const { excluded_categories, changed_category, is_excluded } = req.body;
    const { data: stu } = await apiDb.from('students').select('full_name, adm_no').eq('id', req.params.id).single();
    const { error } = await apiDb
      .from('students')
      .update({ excluded_categories })
      .eq('id', req.params.id);
    if (error) throw error;

    if (stu && changed_category) {
      await logAdminAudit(
        `Student Service Billing Updated — ${stu.adm_no}`,
        `Clerks set "${changed_category}" as ${is_excluded ? 'NOT INCLUDED (Excluded)' : 'INCLUDED'} for ${stu.full_name} (${stu.adm_no}).`
      );
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/announcements', async (req, res) => {
  try {
    const { title, message, target_scope, target_class_id, target_student_id, sender_role, is_fee_reminder } = req.body;
    const { data, error } = await apiDb
      .from('announcements')
      .insert([{
        title: title.trim(),
        message: message.trim(),
        target_scope,
        target_class_id: target_class_id || null,
        target_student_id: target_student_id || null,
        sender_role: sender_role.trim(),
        is_fee_reminder: Boolean(is_fee_reminder)
      }])
      .select()
      .single();
    if (error) throw error;
    res.json({ ok: true, announcement: data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Compatible with both Render (standalone listen) and Vercel (serverless export)
if (!process.env.VERCEL) {
  app.listen(PORT, () => {
    console.log(`StackCrafts Studio School System API running on port ${PORT}`);
  });
}

module.exports = app;
