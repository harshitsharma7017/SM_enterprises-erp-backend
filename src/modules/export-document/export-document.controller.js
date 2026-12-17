import { exportDocumentService } from './export-document.service.js';
import { exportDocumentRepository } from './export-document.repository.js';
import { buildShippingDocument } from '../../services/export-shipping-documents.js';
import { storage } from '../../services/storage.service.js';

export const exportDocumentController = {
  index: async (req, res, next) => {
    try {
      const filters = {
        status: req.query.status,
        buyer_id: req.query.buyer_id,
        order_confirmation_id: req.query.order_confirmation_id,
        company_id: req.query.company_id,
        page: req.query.page,
        limit: req.query.limit
      };
      
      const result = await exportDocumentRepository.findAll(filters);
      
      res.json({
        success: true,
        data: result.rows,
        meta: {
          total: result.total,
          page: parseInt(filters.page, 10) || 1,
          limit: parseInt(filters.limit, 10) || 15
        }
      });
    } catch (error) {
      next(error);
    }
  },

  show: async (req, res, next) => {
    try {
      const entry = await exportDocumentRepository.findById(req.params.id);
      if (!entry) {
        return res.status(404).json({ success: false, message: 'Export Document not found' });
      }
      res.json({ success: true, data: entry });
    } catch (error) {
      next(error);
    }
  },

  update: async (req, res, next) => {
    try {
      await exportDocumentService.update(req.params.id, req.body, req.user.id);
      res.json({
        success: true,
        message: 'Export Document updated successfully'
      });
    } catch (error) {
      next(error);
    }
  },

  destroy: async (req, res, next) => {
    try {
      await exportDocumentService.delete(req.params.id);
      res.json({
        success: true,
        message: 'Export Document deleted successfully'
      });
    } catch (error) {
      next(error);
    }
  },

  // Checklist Methods
  uploadChecklist: async (req, res, next) => {
    try {
      if (!req.file) {
        return res.status(400).json({ success: false, message: 'No file uploaded' });
      }
      // The stored path is the storage key, served at /storage/<key> (local
      // disk or a signed redirect to the bucket — see storage.service.js).
      const relativePath = storage.newKey('export-documents', 'checklist', req.file.originalname);
      await storage.put(relativePath, req.file.buffer, req.file.mimetype);
      try {
        await exportDocumentService.updateChecklist(req.params.id, req.params.checklist_id, {
          path: relativePath,
          originalname: req.file.originalname
        });
      } catch (error) {
        await storage.remove(relativePath);
        throw error;
      }
      res.json({
        success: true,
        message: 'Checklist file uploaded successfully',
        data: {
          file_path: relativePath,
          original_name: req.file.originalname
        }
      });
    } catch (error) {
      next(error);
    }
  },

  resetChecklist: async (req, res, next) => {
    try {
      await exportDocumentService.resetChecklist(req.params.id, req.params.checklist_id);
      res.json({
        success: true,
        message: 'Checklist file reset successfully'
      });
    } catch (error) {
      next(error);
    }
  },

  recordChecklist: async (req, res, next) => {
    try {
      await exportDocumentService.recordChecklist(req.params.id, req.params.checklist_id, req.body, req.user.id);
      res.json({ success: true, message: 'Saved.' });
    } catch (error) {
      next(error);
    }
  },

  /** GET /:id/<document>[/:variant] — the PDF of a 'generated' checklist type. */
  generate: (code) => async (req, res, next) => {
    try {
      const document = await buildShippingDocument(req.params.id, code, req.params.variant);
      if (!document) return res.status(404).json({ success: false, message: 'Document not found' });
      await exportDocumentRepository.markGenerated(req.params.id, code, req.params.variant || null);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${document.filename}"`);
      res.send(document.buffer);
    } catch (error) {
      next(error);
    }
  },
};
