const prisma = require('../config/db');
const { readLineKind, knownUnits, requestingUnits, resolveRequester } = require('../services/procurementItemService');
const { ASSET_CLASSES } = require('../services/assetRegisterService');
const { assetTypeRows } = require('./assets.controller');

// Generate requisition number
const generateRequisitionNo = () => {
  const year = new Date().getFullYear();
  const rand = Math.floor(1000 + Math.random() * 9000);
  return `REQ/${year}/${rand}`;
};

// WHO MAY DO WHAT
// Procurement and Admin work with every requisition. A department head works only with their own department's:
// raises it, changes or deletes it while it is a draft, and sends it for approval. Approving stays with Procurement/Admin.
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const send = (res, err) => {
  if (err.status) return res.status(err.status).json({ error: err.message });
  console.error(err);
  return res.status(500).json({ error: 'Server error' });
};
const headOf = (userId) => prisma.department.findFirst({ where: { head_user_id: userId }, select: { id: true, name: true } });
const NOT_HEAD = 'Your account is not set as the head of a department. Ask the Admin to set it, then try again.';

// The requisition, if this person may work with it
const mine = async (req, id) => {
  const requisition = await prisma.purchaseRequisition.findUnique({ where: { id }, select: { id: true, status: true, department_id: true } });
  if (!requisition) throw fail('Requisition not found', 404);
  if (req.user.role === 'DEPT_HEAD') {
    const dept = await headOf(req.user.id);
    if (!dept || requisition.department_id !== dept.id) throw fail('That requisition belongs to another department', 403);
  }
  return requisition;
};

// How far each requisition has got: the RFQs made from it, their orders and what has been received
const progress = {
  select: {
    id: true, rfq_no: true, status: true, item_ids: true,
    lpos: { select: { id: true, lpo_no: true, status: true, grns: { select: { id: true, grn_no: true, status: true } } } },
  },
};

// GET /api/requisitions - List purchase requisitions
const getRequisitions = async (req, res) => {
  try {
    const { department_id, status, page = 1, limit = 20 } = req.query;
    const skip = (parseInt(page) - 1) * parseInt(limit);

    const where = {};
    if (department_id) where.department_id = department_id;
    if (status) where.status = status;

    // Department heads can only view their department's requisitions
    if (req.user.role === 'DEPT_HEAD') {
      const deptHead = await prisma.department.findUnique({
        where: { head_user_id: req.user.id },
        select: { id: true }
      });
      if (deptHead) {
        where.department_id = deptHead.id;
      } else {
        // If department head has no department assigned, return empty results
        return res.json({
          requisitions: [],
          pagination: {
            total: 0,
            page: parseInt(page),
            limit: parseInt(limit),
            pages: 0,
          },
        });
      }
    }

    const [requisitions, total] = await Promise.all([
      prisma.purchaseRequisition.findMany({
        where,
        include: {
          department: { select: { id: true, name: true } },
          requester: { select: { email: true } },
          approver: { select: { email: true } },
          items: true,
          rfqs: progress,
          _count: { select: { items: true } },
        },
        orderBy: { created_at: 'desc' },
        skip,
        take: parseInt(limit),
      }),
      prisma.purchaseRequisition.count({ where }),
    ]);

    res.json({
      requisitions,
      pagination: {
        total,
        page: parseInt(page),
        limit: parseInt(limit),
        pages: Math.ceil(total / parseInt(limit)),
      },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
};

// GET /api/requisitions/:id - Get requisition by ID
const getRequisitionById = async (req, res) => {
  try {
    await mine(req, req.params.id);
    const requisition = await prisma.purchaseRequisition.findUnique({
      where: { id: req.params.id },
      include: {
        department: { select: { id: true, name: true } },
        requester: { select: { email: true } },
        approver: { select: { email: true } },
        items: true,
        rfqs: progress,
      },
    });
    res.json(requisition);
  } catch (err) { send(res, err); }
};

// GET /api/requisitions/options - what the requisition form offers: stock items, units of measure, kinds of asset,
// and for a department head, the department they are asking for. Names and stock levels only, nothing to edit.
const getRequisitionOptions = async (req, res) => {
  try {
    const [inventory, units, types, unitNames, department] = await Promise.all([
      prisma.inventoryItem.findMany({ select: { id: true, name: true, unit_of_measure: true, current_stock: true, unit_cost: true }, orderBy: { name: 'asc' } }),
      knownUnits(),
      assetTypeRows(),
      requestingUnits(),
      req.user.role === 'DEPT_HEAD' ? headOf(req.user.id) : null,
    ]);
    res.json({
      inventory,
      units,
      unit_names: unitNames,
      asset_options: {
        classes: Object.entries(ASSET_CLASSES).map(([key, c]) => ({ key, label: c.label, code: c.code })),
        categories: types.map((t) => ({ asset_class: t.asset_class, name: t.name, count: t.count })).sort((a, b) => a.name.localeCompare(b.name)),
      },
      department,
    });
  } catch (err) { send(res, err); }
};

// GET /api/requisitions/units - non-academic units to offer (Administration, Store...), plus ones already used
const getRequestingUnits = async (req, res) => {
  try {
    res.json({ units: await requestingUnits() });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
};

// POST /api/requisitions - Create purchase requisition
const createRequisition = async (req, res) => {
  try {
    const { department_id, unit_name, priority, justification, items } = req.body;

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Add at least one item' });
    }
    let requester;
    if (req.user.role === 'DEPT_HEAD') {
      // always for their own department, whatever was sent
      const dept = await headOf(req.user.id);
      if (!dept) return res.status(403).json({ error: NOT_HEAD });
      requester = { department_id: dept.id, unit_name: null };
    } else requester = await resolveRequester({ department_id, unit_name });

    // Calculate total amount
    const totalAmount = items.reduce((sum, item) => sum + (item.unit_price * item.quantity || 0), 0);
    const units = await knownUnits();
    const lines = items.map(item => ({
      item_name: item.item_name,
      description: item.description,
      quantity: item.quantity,
      unit_price: item.unit_price,
      total_price: item.quantity * (item.unit_price || 0),
      specifications: item.specifications,
      ...readLineKind(item, units),
    }));

    const requisition = await prisma.purchaseRequisition.create({
      data: {
        requisition_no: generateRequisitionNo(),
        ...requester,
        requested_by: req.user.id,
        priority,
        justification,
        total_amount: totalAmount,
        status: 'DRAFT',
        items: {
          create: lines,
        },
      },
      include: {
        department: { select: { id: true, name: true } },
        items: true,
      },
    });

    res.status(201).json(requisition);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
};

// PATCH /api/requisitions/:id - Update requisition
const updateRequisition = async (req, res) => {
  try {
    const { priority, justification, status, items } = req.body;
    const head = req.user.role === 'DEPT_HEAD';
    // a department head cannot move a requisition to another department or unit
    const department_id = head ? undefined : req.body.department_id;
    const unit_name = head ? undefined : req.body.unit_name;
    const current = await mine(req, req.params.id);
    if (status && status !== current.status) return res.status(400).json({ error: 'The status changes when a requisition is submitted, approved or rejected' });

    // Lines and who is asking can be changed while the requisition is still a draft; a department head can change nothing after that
    let lineChange = {};
    if (current.status !== 'DRAFT' && (head || (Array.isArray(items) && items.length > 0) || department_id || unit_name)) {
      return res.status(400).json({ error: 'Only a draft requisition can be changed' });
    }
    if (department_id || unit_name) lineChange = { ...(await resolveRequester({ department_id, unit_name })) };
    if (Array.isArray(items) && items.length > 0) {
      const units = await knownUnits();
      lineChange = {
        ...lineChange,
        total_amount: items.reduce((sum, item) => sum + (item.unit_price * item.quantity || 0), 0),
        items: {
          deleteMany: {},
          create: items.map(item => ({
            item_name: item.item_name,
            description: item.description,
            quantity: item.quantity,
            unit_price: item.unit_price,
            total_price: item.quantity * (item.unit_price || 0),
            specifications: item.specifications,
            ...readLineKind(item, units),
          })),
        },
      };
    }

    const requisition = await prisma.purchaseRequisition.update({
      where: { id: req.params.id },
      data: {
        ...(priority && { priority }),
        ...(justification !== undefined && { justification }),
        ...lineChange,
      },
      include: {
        department: { select: { id: true, name: true } },
        items: true,
      },
    });

    res.json(requisition);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
};

// PATCH /api/requisitions/:id/submit - Submit requisition for approval
const submitRequisition = async (req, res) => {
  try {
    const current = await mine(req, req.params.id);
    // a rejected one may be sent again, as before
    if (!['DRAFT', 'REJECTED'].includes(current.status)) return res.status(400).json({ error: 'This requisition has already been submitted' });
    const requisition = await prisma.purchaseRequisition.update({
      where: { id: req.params.id },
      data: { status: 'PENDING_APPROVAL', rejection_reason: null },
    });
    res.json(requisition);
  } catch (err) { send(res, err); }
};

// PATCH /api/requisitions/:id/approve - Approve or reject requisition
const approveRequisition = async (req, res) => {
  try {
    const body = req.body || {};
    const { status, rejection_reason } = body;

    // Default to APPROVED if status not provided
    const approvalStatus = status || 'APPROVED';

    if (!['APPROVED', 'REJECTED'].includes(approvalStatus)) {
      return res.status(400).json({ error: 'Status must be APPROVED or REJECTED' });
    }

    const current = await mine(req, req.params.id);
    if (current.status !== 'PENDING_APPROVAL') return res.status(400).json({ error: 'Only a requisition waiting for approval can be approved or rejected' });

    const requisition = await prisma.purchaseRequisition.update({
      where: { id: req.params.id },
      data: {
        status: approvalStatus,
        approved_by: req.user.id,
        approved_at: new Date(),
        rejection_reason: approvalStatus === 'REJECTED' ? rejection_reason : null,
      },
    });

    res.json(requisition);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('Requisition approval error:', err.message);
    console.error('Error details:', err);
    res.status(500).json({ error: 'Server error', details: err.message });
  }
};

// DELETE /api/requisitions/:id - Delete requisition
const deleteRequisition = async (req, res) => {
  try {
    await mine(req, req.params.id);
    const requisition = await prisma.purchaseRequisition.findUnique({
      where: { id: req.params.id },
      include: { _count: { select: { rfqs: true } } },
    });

    if (requisition.status !== 'DRAFT') {
      return res.status(400).json({ error: 'Can only delete draft requisitions' });
    }

    if (requisition._count.rfqs > 0) {
      return res.status(400).json({ error: 'Cannot delete requisition with associated RFQs' });
    }

    await prisma.purchaseRequisition.delete({ where: { id: req.params.id } });
    res.json({ message: 'Requisition deleted successfully' });
  } catch (err) { send(res, err); }
};

module.exports = {
  getRequisitionOptions,
  getRequestingUnits,
  getRequisitions,
  getRequisitionById,
  createRequisition,
  updateRequisition,
  submitRequisition,
  approveRequisition,
  deleteRequisition,
};
