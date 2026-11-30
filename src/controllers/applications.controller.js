const { departmentLimit } = require('../utils/departmentScope');
const prisma = require('../config/db');
const { uploadDocuments } = require('../middleware/upload');
const csv = require('csv-parser');
const { Readable } = require('stream');
const { v4: uuidv4 } = require('uuid');
const { generateAdmissionNumber, getMonthShortcode } = require('../utils/admissionNumberGenerator');
const { sendAdmissionConfirmation, sendNotification } = require('../services/emailService');
const { normalizeKenyaPhone, PHONE_HELP } = require('../utils/kenyaPhone');
const { typeIdForApplication, typeIdForApproval, assignType } = require('../services/studentTypeService');
const { progressStudent, findExistingStudentMatches } = require('../services/studentProgressionService');
const { getInitialTermForIntake, createStudentBalance } = require('../utils/termHelper');
const { parseLevels } = require('./courses.controller');

// ---------------------------------------------------------------------------
// Entry requirement helpers
// ---------------------------------------------------------------------------

// KCSE grade ladder — index 0 is highest (A), higher index = lower grade
const KCSE_GRADE_LADDER = ['A', 'A-', 'B+', 'B', 'B-', 'C+', 'C', 'C-', 'D+', 'D', 'D-', 'E'];

/**
 * Returns true if `applicantGrade` meets or exceeds `minGrade`.
 * A lower index on the ladder means a higher grade.
 */
function kcseGradeMeetsMinimum(applicantGrade, minGrade) {
  const appIdx = KCSE_GRADE_LADDER.indexOf(applicantGrade);
  const minIdx = KCSE_GRADE_LADDER.indexOf(minGrade);
  if (appIdx === -1 || minIdx === -1) return false;
  return appIdx <= minIdx; // lower index = better grade
}

// Generate unique application number
const generateAppNo = () => {
  const year = new Date().getFullYear();
  const rand = Math.floor(100000 + Math.random() * 900000);
  return `NTVC/APP/${year}/${rand}`;
};

// POST /api/applications — public walk-in submission
const submitApplication = async (req, res) => {
  try {
    const body = req.body;

    // Upload documents to B2
    let docUrls = {};
    if (req.files && Object.keys(req.files).length > 0) {
      const uploaded = await uploadDocuments(req.files, 'documents');
      for (const [key, val] of Object.entries(uploaded)) {
        docUrls[key] = val.url;
      }
    }

    // Validate required fields
    if (!body.surname || !body.other_names || !body.gender || !body.date_of_birth || !body.email || !body.phone) {
      return res.status(400).json({ error: 'Missing required personal details' });
    }

    // Parents who are deceased have no contact details to give
    const truthy = (v) => v === true || v === 'true';
    const fatherDeceased = truthy(body.father_deceased);
    const motherDeceased = truthy(body.mother_deceased);
    const hasDisability = truthy(body.has_disability);
    if (hasDisability && !String(body.disability || '').trim()) {
      return res.status(400).json({ error: 'Please say what the disability is so the college can support you', fields: { disability: 'Describe the disability' } });
    }

    // Kenyan phone numbers: checked and kept in one form (07XXXXXXXX or 01XXXXXXXX)
    const phones = {};
    const phoneErrors = {};
    const checkPhone = (field, label, required) => {
      const raw = body[field];
      if (!String(raw || '').trim()) { if (required) phoneErrors[field] = `${label} is required`; return; }
      const n = normalizeKenyaPhone(raw);
      if (!n) phoneErrors[field] = `${label}: ${PHONE_HELP}`; else phones[field] = n;
    };
    checkPhone('phone', 'Phone number', true);
    checkPhone('parent_phone', 'Parent phone number', false);
    if (!fatherDeceased) checkPhone('father_phone', "Father's phone number", false);
    if (!motherDeceased) checkPhone('mother_phone', "Mother's phone number", false);
    checkPhone('emergency_phone', 'Emergency contact phone number', false);
    if (Object.keys(phoneErrors).length) {
      return res.status(400).json({ error: Object.values(phoneErrors)[0], fields: phoneErrors });
    }

    // ---------------------------------------------------------------------------
    // Validate entry requirements (hard block)
    // ---------------------------------------------------------------------------
    if (body.course_id && body.level_applied) {
      const course = await prisma.course.findUnique({ where: { id: body.course_id } });
      if (course) {
        const levels = parseLevels(course.levels);
        const levelConfig = levels.find(l => l.name === body.level_applied);
        if (levelConfig) {
          // ── Progression bypass ──────────────────────────────────────────────
          // If the level has an allow_progression_from rule AND the applicant
          // declares having completed that prior level, skip KCSE/KCPE check.
          const priorLevelCompleted = (body.prior_level_completed || '').trim();
          const progressionFrom = levelConfig.allow_progression_from || null;
          const qualifiesByProgression =
            progressionFrom && priorLevelCompleted && priorLevelCompleted === progressionFrom;

          if (!qualifiesByProgression) {
            const req = levelConfig.entry_requirement;

            if (req === 'KCSE') {
              const minGrade = levelConfig.min_kcse_grade;
              if (minGrade) {
                const applicantGrade = (body.kcse_grade || '').trim();
                if (!applicantGrade) {
                  return res.status(422).json({
                    error: `${body.level_applied} of ${course.name} requires a KCSE certificate. Please provide your KCSE mean grade.`,
                    requirement_type: 'KCSE',
                    min_grade: minGrade,
                  });
                }
                if (!kcseGradeMeetsMinimum(applicantGrade, minGrade)) {
                  return res.status(422).json({
                    error: `${body.level_applied} of ${course.name} requires a minimum KCSE grade of ${minGrade}. Your grade (${applicantGrade}) does not meet this requirement.`,
                    requirement_type: 'KCSE',
                    min_grade: minGrade,
                    applicant_grade: applicantGrade,
                  });
                }
              }
            } else if (req === 'KCPE') {
              // KCPE is a binary qualifier — any student who completed KCPE qualifies.
              // Marks are collected for record-keeping only, not for eligibility.
              const applicantMarks = body.kcpe_marks ? parseInt(body.kcpe_marks) : null;
              if (applicantMarks == null || isNaN(applicantMarks)) {
                return res.status(422).json({
                  error: `${body.level_applied} of ${course.name} requires a KCPE certificate. Please enter your KCPE marks (any score qualifies).`,
                  requirement_type: 'KCPE',
                });
              }
            }
            // NONE — no requirement, allow through
          }
        }
      }
    }

    const application = await prisma.application.create({
      data: {
        application_no: generateAppNo(),
        type: 'DIRECT',
        surname: body.surname,
        other_names: body.other_names,
        gender: body.gender,
        date_of_birth: new Date(body.date_of_birth),
        nationality: body.nationality || 'Kenyan',
        id_number: body.id_number || null,
        birth_cert_no: body.birth_cert_no || null,
        email: body.email,
        phone: phones.phone,
        address: body.address || null,
        kcpe_index: body.kcpe_index || null,
        kcpe_marks: body.kcpe_marks ? parseInt(body.kcpe_marks) : null,
        kcse_index: body.kcse_index || null,
        kcse_grade: body.kcse_grade || null,
        previous_school: body.previous_school || null,
        parent_names: body.parent_names || null,
        parent_relationship: body.parent_relationship || null,
        parent_phone: phones.parent_phone || null,
        parent_email: body.parent_email || null,
        
        father_deceased: fatherDeceased,
        father_present: !fatherDeceased && (body.father_present === undefined || truthy(body.father_present)),
        father_name: fatherDeceased ? null : (body.father_name || null),
        father_phone: fatherDeceased ? null : (phones.father_phone || null),
        father_email: fatherDeceased ? null : (body.father_email || null),
        father_occupation: fatherDeceased ? null : (body.father_occupation || null),

        mother_deceased: motherDeceased,
        mother_present: !motherDeceased && (body.mother_present === undefined || truthy(body.mother_present)),
        mother_name: motherDeceased ? null : (body.mother_name || null),
        mother_phone: motherDeceased ? null : (phones.mother_phone || null),
        mother_email: motherDeceased ? null : (body.mother_email || null),
        mother_occupation: motherDeceased ? null : (body.mother_occupation || null),

        medical_conditions: body.medical_conditions || null,
        allergies: body.allergies || null,
        has_disability: hasDisability,
        disability: hasDisability ? String(body.disability).trim() : null,
        confirmed_at: truthy(body.confirmed) ? new Date() : null,
        emergency_person: body.emergency_person || null,
        emergency_phone: phones.emergency_phone || null,
        course_id: body.course_id || null,
        department_id: body.department_id || null,
        level_applied: body.level_applied || null,
        prior_level_completed: body.prior_level_completed || null,
        doc_kcpe: docUrls.doc_kcpe || null,
        doc_kcse: docUrls.doc_kcse || null,
        doc_id_copy: docUrls.doc_id_copy || null,
        doc_birth_cert: docUrls.doc_birth_cert || null,
        doc_medical: docUrls.doc_medical || null,
        // ID copies (front and back)
        id_copy_front_url: docUrls.id_copy_front || null,
        id_copy_back_url: docUrls.id_copy_back || null,
        parent_id_copy_front_url: docUrls.parent_id_copy_front || null,
        parent_id_copy_back_url: docUrls.parent_id_copy_back || null,
      },
    });

    // A receipt by email (does not hold up or fail the submission)
    sendNotification(
      application.email,
      'We have received your application - North Horr TVC',
      `<p>Dear ${application.other_names || 'Applicant'},</p>` +
      `<p>Thank you for applying to North Horr Technical and Vocational College. We have received your application.</p>` +
      `<p>Your reference number is <strong>${application.application_no}</strong>. Please keep it safe.</p>` +
      `<p>We will review your application and write to you at this email address about the outcome, so please check your email regularly, including your spam or junk folder.</p>` +
      `<p>North Horr Technical and Vocational College</p>`
    ).catch((err) => console.error('Failed to send application receipt:', err));

    res.status(201).json({
      message: 'Application submitted successfully',
      application_no: application.application_no,
      id: application.id,
    });
  } catch (err) {
    console.error('Application submission error:', err);
    res.status(500).json({ error: 'Failed to submit application' });
  }
};

// GET /api/applications — Admin/Dept Head
const getApplications = async (req, res) => {
  try {
    const { status, department_id, course_id, level_applied, type, date_from, date_to, page = 1, limit = 20, search } = req.query;
    const lim = Math.min(100, Math.max(1, parseInt(limit) || 20));
    const skip = (Math.max(1, parseInt(page) || 1) - 1) * lim;

    const where = {};
    if (status) where.status = status;
    if (type) where.type = type;
    if (course_id) where.course_id = course_id;
    if (level_applied) where.level_applied = level_applied;
    if (date_from || date_to) {
      const from = date_from ? new Date(date_from) : null;
      const to = date_to ? new Date(date_to) : null;
      if (to) to.setHours(23, 59, 59, 999);
      where.created_at = { ...(from && !isNaN(from) && { gte: from }), ...(to && !isNaN(to) && { lte: to }) };
    }

    // Dept head can only see their department (and nothing if they head none)
    const onlyDept = await departmentLimit(req.user);
    if (onlyDept) where.department_id = onlyDept;
    else if (department_id) where.department_id = department_id;

    if (search) {
      where.OR = [
        { surname: { contains: search, mode: 'insensitive' } },
        { other_names: { contains: search, mode: 'insensitive' } },
        { email: { contains: search, mode: 'insensitive' } },
        { application_no: { contains: search, mode: 'insensitive' } },
      ];
    }

    const [applications, total] = await Promise.all([
      prisma.application.findMany({
        where,
        include: {
          course: { select: { id: true, name: true } },
          department: { select: { id: true, name: true } },
          reviewer: { select: { id: true, email: true } },
        },
        orderBy: { created_at: 'desc' },
        skip,
        take: lim,
      }),
      prisma.application.count({ where }),
    ]);

    res.json({
      applications,
      pagination: {
        total,
        page: parseInt(page),
        limit: lim,
        pages: Math.max(1, Math.ceil(total / lim)),
      },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
};

// GET /api/applications/:id
const getApplicationById = async (req, res) => {
  try {
    const app = await prisma.application.findUnique({
      where: { id: req.params.id },
      include: {
        course: true,
        department: true,
        reviewer: { select: { id: true, email: true } },
        student: { select: { id: true, admission_no: true } },
      },
    });
    if (!app) return res.status(404).json({ error: 'Application not found' });
    const limit = await departmentLimit(req.user);
    if (limit && app.department_id !== limit) return res.status(403).json({ error: 'Access denied. That application is for another department.' });
    res.json(app);
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
};

// PATCH /api/applications/:id/status — Admin approve/reject
const updateApplicationStatus = async (req, res) => {
  try {
    const { status, review_notes, intake, year, continue_student_id, create_new, student_type_id } = req.body;
    const validStatuses = ['UNDER_REVIEW', 'APPROVED', 'REJECTED'];

    if (!validStatuses.includes(status)) {
      return res.status(400).json({ error: `Status must be one of: ${validStatuses.join(', ')}` });
    }

    // Fetch WITH student relation so we can detect duplicates correctly
    const application = await prisma.application.findUnique({
      where: { id: req.params.id },
      include: { student: { select: { id: true, admission_no: true } } },
    });
    if (!application) return res.status(404).json({ error: 'Application not found' });

    // ── PRE-APPROVAL VALIDATION (before any DB writes) ──────────────────────
    if (status === 'APPROVED') {
      // Guard: already has a linked student — block double-approve
      if (application.student) {
        return res.status(400).json({
          error: `This application is already linked to student ${application.student.admission_no}. Cannot approve again.`,
        });
      }
      // Guard: email required
      if (!application.email) {
        return res.status(400).json({
          error: 'Cannot approve application without an email address. Please add it first.',
        });
      }
      // Guard: a student type chosen on approval must exist and be on
      try { await typeIdForApproval(student_type_id, application.type); }
      catch (e) { if (e.status) return res.status(e.status).json({ error: e.message }); throw e; }
      // Guard: course + department required
      if (!application.course_id || !application.department_id) {
        return res.status(400).json({
          error: 'Cannot approve application without course and department. Please set these fields first.',
        });
      }
    }

    // ── NON-APPROVAL PATH (UNDER_REVIEW / REJECTED) ─────────────────────────
    if (status !== 'APPROVED') {
      const updated = await prisma.application.update({
        where: { id: req.params.id },
        data: {
          status,
          reviewed_by: req.user.id,
          reviewed_at: new Date(),
          review_notes: review_notes || null,
        },
      });
      return res.json({ message: `Application ${status.toLowerCase()}`, application: updated });
    }

    // ── RETURNING STUDENT ────────────────────────────────────────────────────
    // A student who finished a level and is applying for the next one continues on their existing
    // record (new admission number, history kept) instead of becoming a second student.
    const intakeForApproval = ['JANUARY', 'MAY', 'SEPTEMBER'].includes(intake) ? intake : 'SEPTEMBER';
    const yearForApproval = parseInt(year) || new Date().getFullYear();

    if (continue_student_id) {
      const existing = await prisma.student.findUnique({
        where: { id: continue_student_id },
        include: { user: { select: { email: true } }, application: { select: { surname: true, other_names: true } } },
      });
      if (!existing) return res.status(404).json({ error: 'The student to continue was not found' });

      const term = await getInitialTermForIntake(intakeForApproval, yearForApproval);
      const newLevel = application.level_applied || existing.level;

      let result;
      try {
        result = await progressStudent({
          studentId: existing.id,
          term,
          newLevel,
          newIntake: intakeForApproval,
          newYear: yearForApproval,
          newCourseId: application.course_id,
          newDepartmentId: application.department_id,
          notes: review_notes || `Re-admitted to ${newLevel} (application ${application.application_no})`,
          userId: req.user.id,
          kind: 'RE_ADMISSION',
        });
      } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        throw err;
      }

      // a type chosen on approval is applied from the term they are re-admitted to
      if (student_type_id) await assignType([existing.id], student_type_id, { fromTerm: term, apply: true });

      const updated = await prisma.application.update({
        where: { id: application.id },
        data: {
          status: 'APPROVED',
          reviewed_by: req.user.id,
          reviewed_at: new Date(),
          review_notes: review_notes || null,
          continuing_student_id: existing.id,
        },
      });

      sendNotification(
        existing.user?.email,
        `Admission to ${newLevel} - North Horr TVC`,
        `<p>Dear ${existing.application?.surname || 'Student'},</p><p>Your application for <strong>${newLevel}</strong> has been approved. ` +
        `Your new admission number is <strong>${result.newAdmissionNo}</strong> (previously ${existing.admission_no}). ` +
        `Log in with your existing account to see your updated details.</p>`
      ).catch((err) => console.error('Failed to send re-admission email:', err));

      return res.json({
        message: 'Application approved. Existing student continued on their record.',
        application: updated,
        continued_student: {
          id: existing.id,
          previous_admission_no: existing.admission_no,
          admission_no: result.newAdmissionNo,
          level: newLevel,
          intake: intakeForApproval,
          year: yearForApproval,
        },
      });
    }

    if (!create_new) {
      const matches = await findExistingStudentMatches(application);
      if (matches.length > 0) {
        return res.status(409).json({
          code: 'EXISTING_STUDENT',
          error: 'This applicant may already be a student. Continue their existing record or confirm they are new.',
          matches,
        });
      }
    }

    // ── APPROVAL PATH ────────────────────────────────────────────────────────
    // Prepare all data BEFORE touching the DB, so we can run an atomic transaction
    const bcrypt = require('bcryptjs');
    const email = application.email;
    const tempPassword = `NTVC@${new Date().getFullYear()}`;
    const hashed = await bcrypt.hash(tempPassword, 12);

    const intakeMap = { JANUARY: 'JANUARY', MAY: 'MAY', SEPTEMBER: 'SEPTEMBER' };
    const studentIntake = intakeMap[intake] || 'SEPTEMBER';
    const studentYear = parseInt(year) || new Date().getFullYear();

    const levelStr = application.level_applied || 'Level 4';
    const levelMatch = levelStr.match(/\d+/);
    const levelCode = levelMatch ? `L${levelMatch[0]}` : 'L4';

    const admissionNo = await generateAdmissionNumber(
      application.course_id,
      levelCode,
      studentIntake,
      studentYear
    );
    const monthShortcode = getMonthShortcode(studentIntake);
    const initialTerm = await getInitialTermForIntake(studentIntake, studentYear);

    // Create/find user account (idempotent — safe outside transaction)
    let user = await prisma.user.findUnique({ where: { email } });
    if (!user) {
      user = await prisma.user.create({
        data: { email, password: hashed, role: 'STUDENT', must_change_password: true },
      });
    }

    // Check if this user already has a student record
    const existingStudent = await prisma.student.findUnique({ where: { user_id: user.id } });
    if (existingStudent) {
      return res.status(400).json({
        error: `This applicant's email is already linked to an existing student (Admission No: ${existingStudent.admission_no}). Cannot create a new student record for this user.`,
      });
    }

    // Atomic transaction: status update + student creation succeed or both rollback
    // This prevents the "APPROVED with no student" state from ever occurring.
    const [updated, student] = await prisma.$transaction([
      prisma.application.update({
        where: { id: req.params.id },
        data: {
          status: 'APPROVED',
          reviewed_by: req.user.id,
          reviewed_at: new Date(),
          review_notes: review_notes || null,
        },
      }),
      prisma.student.create({
        data: {
          admission_no: admissionNo,
          user_id: user.id,
          application_id: application.id,
          course_id: application.course_id,
          department_id: application.department_id,
          level: levelStr,
          intake: studentIntake,
          year: studentYear,
          admission_month_shortcode: monthShortcode,
          current_term_id: initialTerm.id,
          student_type_id: await typeIdForApproval(student_type_id, application.type),
          id_copy_front_url: application.id_copy_front_url,
          id_copy_back_url: application.id_copy_back_url,
          parent_id_copy_front_url: application.parent_id_copy_front_url,
          parent_id_copy_back_url: application.parent_id_copy_back_url,
          kcse_certificate_url: application.doc_kcse,
          birth_certificate_url: application.doc_birth_cert,
          medical_report_url: application.doc_medical,
          status: 'ACTIVE',
        },
      }),
    ]);

    // Create StudentBalance after the transaction succeeds
    await createStudentBalance(student.id, initialTerm.id, levelStr);

    // Fetch course/dept names for the email
    let courseName = 'N/A';
    let departmentName = 'N/A';
    if (application.course_id) {
      const course = await prisma.course.findUnique({ where: { id: application.course_id } });
      courseName = course?.name || 'N/A';
    }
    if (application.department_id) {
      const department = await prisma.department.findUnique({ where: { id: application.department_id } });
      departmentName = department?.name || 'N/A';
    }

    // Send email asynchronously — don't block the response
    sendAdmissionConfirmation(email, {
      student_name: `${application.surname} ${application.other_names}`,
      admission_no: admissionNo,
      course: courseName,
      department: departmentName,
      level: levelStr,
      intake: studentIntake,
      year: studentYear,
    }, tempPassword).catch(err => {
      console.error('Failed to send admission email:', err);
    });

    return res.json({
      message: 'Application approved. Student account created.',
      application: updated,
      student_credentials: {
        email,
        temporary_password: tempPassword,
        admission_no: admissionNo,
        note: 'Student should change password on first login',
      },
    });
  } catch (err) {
    console.error('Status update error:', err);
    res.status(500).json({ error: 'Server error', details: err.message });
  }
};

// Runs the single-application approval for one application and captures its answer
const approveOne = (user, id, body) => new Promise((resolve) => {
  const res = {
    statusCode: 200,
    status(c) { this.statusCode = c; return this; },
    json(x) { resolve({ ...x, http: this.statusCode }); return this; },
  };
  updateApplicationStatus({ params: { id }, body, user, headers: {} }, res).catch((e) => resolve({ http: 500, error: e.message }));
});

// POST /api/applications/bulk-approve { application_ids, student_type_id?, intake?, year?, review_notes? }
// Approves many applications in one go, giving every new student the chosen student type (or, with none chosen, the
// type that matches how they applied). Applicants who may already be students, or who are missing a course, are not
// approved: they are listed so each can be dealt with on its own.
const bulkApproveApplications = async (req, res) => {
  try {
    const ids = [...new Set(Array.isArray(req.body.application_ids) ? req.body.application_ids.filter(Boolean) : [])];
    if (ids.length === 0) return res.status(400).json({ error: 'Choose the applications to approve' });
    if (ids.length > 200) return res.status(400).json({ error: 'Approve at most 200 applications at a time' });
    const { student_type_id, intake, year, review_notes } = req.body;
    try { await typeIdForApproval(student_type_id, null); }
    catch (e) { if (e.status) return res.status(e.status).json({ error: e.message }); throw e; }

    const apps = await prisma.application.findMany({ where: { id: { in: ids } }, select: { id: true, application_no: true, surname: true, other_names: true, status: true } });
    const byId = new Map(apps.map((a) => [a.id, a]));
    const out = { approved: [], needs_review: [], failed: [], skipped: [] };

    for (const id of ids) {
      const a = byId.get(id);
      if (!a) { out.failed.push({ id, error: 'Application not found' }); continue; }
      const who = { id, application_no: a.application_no, name: `${a.surname} ${a.other_names}`.trim() };
      if (!['PENDING', 'UNDER_REVIEW'].includes(a.status)) { out.skipped.push({ ...who, reason: `Already ${a.status.toLowerCase()}` }); continue; }
      // one at a time: admission numbers are handed out in order
      const r = await approveOne(req.user, id, { status: 'APPROVED', intake, year, review_notes, student_type_id });
      if (r.http === 200) out.approved.push({ ...who, admission_no: r.student_credentials?.admission_no || r.continued_student?.admission_no || null });
      else if (r.http === 409 && r.matches) out.needs_review.push({ ...who, reason: `May already be student ${r.matches.map((m) => m.admission_no).join(', ')}. Review it on its own.` });
      else out.failed.push({ ...who, error: r.error || 'Could not approve' });
    }

    res.json({
      message: `${out.approved.length} approved${out.needs_review.length ? `, ${out.needs_review.length} need a look` : ''}${out.failed.length ? `, ${out.failed.length} could not be approved` : ''}.`,
      ...out,
    });
  } catch (err) {
    console.error('Bulk approve error:', err);
    res.status(500).json({ error: 'Server error' });
  }
};

// POST /api/applications/import/kuccps — CSV upload
const importKuccps = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'CSV file is required' });
    }

    const results = [];
    const errors = [];

    const stream = Readable.from(req.file.buffer.toString());
    await new Promise((resolve, reject) => {
      stream
        .pipe(csv())
        .on('data', (row) => results.push(row))
        .on('end', resolve)
        .on('error', reject);
    });

    const created = [];
    for (const row of results) {
      try {
        const app = await prisma.application.create({
          data: {
            application_no: generateAppNo(),
            type: 'KUCCPS',
            surname: row.surname || row.Surname || '',
            other_names: row.other_names || row['Other Names'] || '',
            gender: row.gender || row.Gender || '',
            date_of_birth: new Date(row.dob || row.DOB || '2000-01-01'),
            email: row.email || row.Email || null, // Allow null for students without email
            phone: row.phone || row.Phone || '',
            kcse_index: row.kcse_index || row['KCSE Index'] || null,
            kcse_grade: row.kcse_grade || row['KCSE Grade'] || null,
            status: 'PENDING', // Set to PENDING instead of APPROVED
          },
        });
        created.push(app.application_no);
      } catch (e) {
        errors.push({ row, error: e.message });
      }
    }

    res.json({
      message: `KUCCPS import complete. Applications created as PENDING. Admin must set course, department, intake, and level before approving to generate student IDs.`,
      imported: created.length,
      errors: errors.length,
      error_details: errors,
    });
  } catch (err) {
    console.error('KUCCPS import error:', err);
    res.status(500).json({ error: 'Import failed' });
  }
};

// GET /api/applications/my — Student views their own application
const getMyApplication = async (req, res) => {
  try {
    const student = await prisma.student.findUnique({
      where: { user_id: req.user.id },
      include: { application: true },
    });
    if (!student) return res.status(404).json({ error: 'No application found' });
    res.json(student.application);
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
};

// PATCH /api/applications/:id/documents — Update application documents and data
const updateApplicationDocuments = async (req, res) => {
  try {
    const applicationId = req.params.id;
    const body = req.body;
    
    // Upload documents to B2
    let docUrls = {};
    if (req.files && Object.keys(req.files).length > 0) {
      const uploaded = await uploadDocuments(req.files, 'documents');
      for (const [key, val] of Object.entries(uploaded)) {
        docUrls[key] = val.url;
      }
    }

    // Build update data - only update fields that were provided
    const updateData = {};
    
    // Personal details
    if (body.surname) updateData.surname = body.surname;
    if (body.other_names) updateData.other_names = body.other_names;
    if (body.gender) updateData.gender = body.gender;
    if (body.date_of_birth) updateData.date_of_birth = new Date(body.date_of_birth);
    if (body.nationality) updateData.nationality = body.nationality;
    if (body.religion) updateData.religion = body.religion;
    if (body.id_number) updateData.id_number = body.id_number;
    if (body.birth_cert_no) updateData.birth_cert_no = body.birth_cert_no;
    
    // Contact information
    if (body.email) updateData.email = body.email;
    if (body.phone) updateData.phone = body.phone;
    if (body.address) updateData.address = body.address;
    
    // Academic information
    if (body.kcpe_index) updateData.kcpe_index = body.kcpe_index;
    if (body.kcpe_marks) updateData.kcpe_marks = parseInt(body.kcpe_marks);
    if (body.kcse_index) updateData.kcse_index = body.kcse_index;
    if (body.kcse_grade) updateData.kcse_grade = body.kcse_grade;
    if (body.previous_school) updateData.previous_school = body.previous_school;
    
    // Parent/Guardian information
    if (body.parent_names) updateData.parent_names = body.parent_names;
    if (body.parent_relationship) updateData.parent_relationship = body.parent_relationship;
    if (body.parent_phone) updateData.parent_phone = body.parent_phone;
    if (body.parent_email) updateData.parent_email = body.parent_email;
    
    // Father information
    if (body.father_present !== undefined) updateData.father_present = body.father_present === 'true' || body.father_present === true;
    if (body.father_name) updateData.father_name = body.father_name;
    if (body.father_phone) updateData.father_phone = body.father_phone;
    if (body.father_email) updateData.father_email = body.father_email;
    if (body.father_occupation) updateData.father_occupation = body.father_occupation;
    
    // Mother information
    if (body.mother_present !== undefined) updateData.mother_present = body.mother_present === 'true' || body.mother_present === true;
    if (body.mother_name) updateData.mother_name = body.mother_name;
    if (body.mother_phone) updateData.mother_phone = body.mother_phone;
    if (body.mother_email) updateData.mother_email = body.mother_email;
    if (body.mother_occupation) updateData.mother_occupation = body.mother_occupation;
    
    // Medical information
    if (body.medical_conditions) updateData.medical_conditions = body.medical_conditions;
    if (body.allergies) updateData.allergies = body.allergies;
    if (body.disability) updateData.disability = body.disability;
    if (body.emergency_person) updateData.emergency_person = body.emergency_person;
    if (body.emergency_phone) updateData.emergency_phone = body.emergency_phone;
    
    // Course selection
    if (body.course_id) updateData.course_id = body.course_id;
    if (body.department_id) updateData.department_id = body.department_id;
    if (body.level_applied) updateData.level_applied = body.level_applied;
    if (body.prior_level_completed !== undefined) updateData.prior_level_completed = body.prior_level_completed || null;
    
    // Documents
    if (docUrls.doc_kcpe) updateData.doc_kcpe = docUrls.doc_kcpe;
    if (docUrls.doc_kcse) updateData.doc_kcse = docUrls.doc_kcse;
    if (docUrls.doc_id_copy) updateData.doc_id_copy = docUrls.doc_id_copy;
    if (docUrls.doc_birth_cert) updateData.doc_birth_cert = docUrls.doc_birth_cert;
    if (docUrls.doc_medical) updateData.doc_medical = docUrls.doc_medical;
    if (docUrls.id_copy_front) updateData.id_copy_front_url = docUrls.id_copy_front;
    if (docUrls.id_copy_back) updateData.id_copy_back_url = docUrls.id_copy_back;
    if (docUrls.parent_id_copy_front) updateData.parent_id_copy_front_url = docUrls.parent_id_copy_front;
    if (docUrls.parent_id_copy_back) updateData.parent_id_copy_back_url = docUrls.parent_id_copy_back;

    // Update application
    const updated = await prisma.application.update({
      where: { id: applicationId },
      data: updateData,
    });

    res.json({
      message: 'Application updated successfully',
      application: updated,
    });
  } catch (err) {
    console.error('Application update error:', err);
    res.status(500).json({ error: 'Failed to update application' });
  }
};

module.exports = {
  bulkApproveApplications,
  submitApplication,
  getApplications,
  getApplicationById,
  updateApplicationStatus,
  importKuccps,
  getMyApplication,
  updateApplicationDocuments,
};
