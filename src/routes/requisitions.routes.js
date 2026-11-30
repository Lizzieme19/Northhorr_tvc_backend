const express = require('express');
const router = express.Router();
const { authenticate } = require('../middleware/auth');
const { requireRoles } = require('../middleware/roles');
const {
  getRequisitions,
  getRequestingUnits,
  getRequisitionOptions,
  getRequisitionById,
  createRequisition,
  updateRequisition,
  submitRequisition,
  approveRequisition,
  deleteRequisition,
} = require('../controllers/requisitions.controller');

/**
 * @swagger
 * /api/requisitions:
 *   get:
 *     summary: List purchase requisitions (Admin/Procurement only)
 *     tags: [Procurement]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *           enum: [DRAFT, PENDING, APPROVED, REJECTED]
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: List of requisitions
 */
router.get('/', authenticate, requireRoles('ADMIN', 'PROCUREMENT', 'DEPT_HEAD'), getRequisitions);

/**
 * @swagger
 * /api/requisitions:
 *   post:
 *     summary: Create purchase requisition (DEPT_HEAD, ADMIN, PROCUREMENT)
 *     tags: [Procurement]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               department_id:
 *                 type: string
 *               items:
 *                 type: array
 *                 items:
 *                   type: object
 *     responses:
 *       201:
 *         description: Requisition created
 */
router.post('/', authenticate, requireRoles('DEPT_HEAD', 'ADMIN', 'PROCUREMENT'), createRequisition);

/**
 * @swagger
 * /api/requisitions/{id}:
 *   get:
 *     summary: Get requisition by ID
 *     tags: [Procurement]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Requisition details
 */
/**
 * @swagger
 * /api/requisitions/units:
 *   get:
 *     summary: Non-academic units that can request items (Administration, Store...), plus ones already used
 *     tags: [Procurement]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Unit names
 */
router.get('/units', authenticate, requireRoles('ADMIN', 'PROCUREMENT', 'DEPT_HEAD'), getRequestingUnits);

/**
 * @swagger
 * /api/requisitions/options:
 *   get:
 *     summary: Stock items, units, kinds of asset and (for a department head) their department, for the requisition form
 *     tags: [Requisitions]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: The choices
 */
router.get('/options', authenticate, requireRoles('ADMIN', 'PROCUREMENT', 'DEPT_HEAD'), getRequisitionOptions);

router.get('/:id', authenticate, requireRoles('ADMIN', 'PROCUREMENT', 'DEPT_HEAD'), getRequisitionById);

/**
 * @swagger
 * /api/requisitions/{id}:
 *   patch:
 *     summary: Update requisition
 *     tags: [Procurement]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *     responses:
 *       200:
 *         description: Requisition updated
 */
router.patch('/:id', authenticate, requireRoles('ADMIN', 'PROCUREMENT', 'DEPT_HEAD'), updateRequisition);

/**
 * @swagger
 * /api/requisitions/{id}/submit:
 *   patch:
 *     summary: Submit requisition for approval
 *     tags: [Procurement]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Requisition submitted
 */
router.patch('/:id/submit', authenticate, requireRoles('ADMIN', 'PROCUREMENT', 'DEPT_HEAD'), submitRequisition);

/**
 * @swagger
 * /api/requisitions/{id}/approve:
 *   patch:
 *     summary: Approve requisition (Admin/Procurement only)
 *     tags: [Procurement]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Requisition approved
 */
router.patch('/:id/approve', authenticate, requireRoles('ADMIN', 'PROCUREMENT'), approveRequisition);

/**
 * @swagger
 * /api/requisitions/{id}:
 *   delete:
 *     summary: Delete requisition
 *     tags: [Procurement]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Requisition deleted
 */
router.delete('/:id', authenticate, requireRoles('ADMIN', 'PROCUREMENT', 'DEPT_HEAD'), deleteRequisition);

module.exports = router;
