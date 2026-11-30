const prisma = require('../config/db');

// A DEPARTMENT HEAD SEES AND CHANGES ONLY THEIR OWN DEPARTMENT. One who has not been set as the head of any
// department sees nothing: an account with the role but no department must not fall through to "everything".

const NO_DEPARTMENT = 'no-department'; // matches no record

const headDepartment = (userId) => prisma.department.findFirst({ where: { head_user_id: userId }, select: { id: true, name: true } });

// For list queries: null = no limit (not a department head), otherwise the only department_id they may see
const departmentLimit = async (user) => {
  if (user.role !== 'DEPT_HEAD') return null;
  return (await headDepartment(user.id))?.id || NO_DEPARTMENT;
};

// May this person work with this student? Anyone who is not a department head is limited elsewhere.
const headMaySeeStudent = async (user, studentId) => {
  if (user.role !== 'DEPT_HEAD') return true;
  const limit = await departmentLimit(user);
  const student = await prisma.student.findUnique({ where: { id: studentId }, select: { department_id: true } });
  return Boolean(student && student.department_id === limit);
};

module.exports = { NO_DEPARTMENT, headDepartment, departmentLimit, headMaySeeStudent };
