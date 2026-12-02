const Material = require('../models/Material');
const Course = require('../models/Course');
const Enrolment = require('../models/Enrolment');
const {
  isSupabaseEnabled,
  uploadFile,
  attachSignedUrls,
  deleteStoredFile
} = require('../utils/storageService');

// @desc    Get course study materials
// @route   GET /api/materials
// @access  Private (Authorized users)
const getMaterials = async (req, res, next) => {
  try {
    const isTutorOrAdmin = req.user.role === 'tutor' || req.user.role === 'admin';
    const allMaterials = await Material.find();

    let permitted = [];

    if (isTutorOrAdmin) {
      permitted = allMaterials;
    } else {
      const studentId = String(req.user._id || req.user.id);
      const studentEnrolments = await Enrolment.find({
        studentId,
        status: 'approved'
      });
      const approvedCourseIds = studentEnrolments.map(e => String(e.courseId));

      permitted = allMaterials.filter(m => 
        m.visibility === 'public' || approvedCourseIds.includes(String(m.courseId))
      );
    }

    if (req.query.courseId) {
      permitted = permitted.filter(m => String(m.courseId) === String(req.query.courseId));
    }

    if (req.query.fileType) {
      permitted = permitted.filter(m => m.fileType === req.query.fileType);
    }

    const materialsWithUrls = await attachSignedUrls(permitted);

    res.json({
      success: true,
      count: materialsWithUrls.length,
      materials: materialsWithUrls
    });
  } catch (err) {
    next(err);
  }
};

// @desc    Upload new study material
// @route   POST /api/materials
// @access  Private (Tutor/Admin)
const createMaterial = async (req, res, next) => {
  try {
    const { courseId, title, description, fileType, visibility } = req.body;

    if (!courseId || !title) {
      return res.status(400).json({ success: false, message: 'Course ID and title are required.' });
    }

    if (isSupabaseEnabled() && !req.file) {
      return res.status(400).json({
        success: false,
        message: 'Please attach a study material file to upload.'
      });
    }

    const course = await Course.findById(courseId);
    if (!course) {
      return res.status(404).json({ success: false, message: 'Specified course not found.' });
    }

    let storageProvider = 'local';
    let fileName = 'Study_Notes.pdf';
    let fileKey = 'sample-pdf-key';
    let fileUrl = '/uploads/sample-study-material.pdf';
    let fileSize = '1.4 MB';

    if (req.file) {
      const uploaded = await uploadFile(req.file, `materials/${courseId}`);
      storageProvider = uploaded.storageProvider;
      fileName = uploaded.fileName;
      fileKey = uploaded.fileKey;
      fileUrl = uploaded.fileUrl;
      fileSize = uploaded.fileSize;
    }

    const material = await Material.create({
      courseId: String(courseId),
      courseTitle: course.title,
      title: title.trim(),
      description: description || '',
      fileKey,
      fileName,
      fileType: fileType || 'pdf',
      fileUrl: storageProvider === 'supabase' ? '' : fileUrl,
      fileSize,
      storageProvider,
      uploadedBy: String(req.user._id || req.user.id),
      uploaderName: req.user.name,
      visibility: visibility || 'enrolled'
    });

    res.status(201).json({
      success: true,
      message: 'Learning resource uploaded successfully.',
      material: storageProvider === 'supabase' ? { ...material, fileUrl } : material
    });
  } catch (err) {
    next(err);
  }
};

// @desc    Delete material
// @route   DELETE /api/materials/:id
// @access  Private (Tutor/Admin)
const deleteMaterial = async (req, res, next) => {
  try {
    const material = await Material.findById(req.params.id);
    if (!material) {
      return res.status(404).json({ success: false, message: 'Material not found.' });
    }

    await deleteStoredFile(material);
    await Material.findByIdAndDelete(req.params.id);

    res.json({
      success: true,
      message: 'Material removed successfully.'
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getMaterials,
  createMaterial,
  deleteMaterial
};
