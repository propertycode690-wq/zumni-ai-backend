import crypto from 'crypto';
import { getPool } from '../../db/pool.js';
import { DocumentSanitizer } from './documentSanitizer.js';
import { KnowledgePipelineService } from './knowledgePipelineService.js';
import { SoftwareRegistry } from '../orchestrator/softwareRegistry.js';

export class KnowledgeController {
  /**
   * List all registered software ecosystems and their knowledge lifecycle status.
   */
  static async listSoftwares(req, res, next) {
    try {
      const softwares = SoftwareRegistry.listAllSoftwares();
      res.json({ success: true, softwares });
    } catch (err) {
      next(err);
    }
  }

  /**
   * List documents for a given software ecosystem.
   */
  static async listDocuments(req, res, next) {
    try {
      const { softwareId } = req.query;
      if (!softwareId) {
        return res.status(400).json({ success: false, error: 'softwareId is required' });
      }
      const documents = await KnowledgePipelineService.listDocuments({
        softwareId,
        tenantId: req.user?.tenantId || null
      });
      res.json({ success: true, documents });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Upload and stage a new document for a software ecosystem.
   */
  static async uploadDocument(req, res, next) {
    try {
      const { softwareId, documentName, documentType, content } = req.body;
      const document = await KnowledgePipelineService.uploadDocument({
        softwareId,
        tenantId: req.user?.tenantId || 'default_tenant',
        documentName,
        documentType: documentType || 'markdown',
        content,
        uploadUser: req.user?.id || 'admin'
      });
      res.status(201).json({ success: true, document });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Delete a document.
   */
  static async deleteDocument(req, res, next) {
    try {
      const { id } = req.params;
      const { softwareId } = req.query;
      if (!softwareId) {
        return res.status(400).json({ success: false, error: 'softwareId query param is required' });
      }
      const result = await KnowledgePipelineService.deleteDocument({
        id,
        softwareId,
        userId: req.user?.id || 'admin'
      });
      res.json({ success: true, result });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Index knowledge documents for a software ecosystem.
   */
  static async indexSoftware(req, res, next) {
    try {
      const { softwareId } = req.body;
      if (!softwareId) {
        return res.status(400).json({ success: false, error: 'softwareId is required' });
      }
      const result = await KnowledgePipelineService.indexSoftwareKnowledge({
        softwareId,
        userId: req.user?.id || 'admin'
      });
      res.json({ success: true, result });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Evaluate retrieval quality on test questions.
   */
  static async testKnowledge(req, res, next) {
    try {
      const { softwareId, testQuestion, expectedAnswer } = req.body;
      if (!softwareId || !testQuestion) {
        return res.status(400).json({ success: false, error: 'softwareId and testQuestion are required' });
      }
      const evaluation = await KnowledgePipelineService.testKnowledgeRetrieval({
        softwareId,
        testQuestion,
        expectedAnswer,
        testedBy: req.user?.id || 'admin'
      });
      res.json({ success: true, evaluation });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Publish the verified draft knowledge version.
   */
  static async publishVersion(req, res, next) {
    try {
      const { softwareId } = req.body;
      if (!softwareId) {
        return res.status(400).json({ success: false, error: 'softwareId is required' });
      }
      const publication = await KnowledgePipelineService.publishKnowledgeVersion({
        softwareId,
        userId: req.user?.id || 'admin'
      });
      res.json({ success: true, publication });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Rollback knowledge version.
   */
  static async rollbackVersion(req, res, next) {
    try {
      const { softwareId, targetVersion } = req.body;
      if (!softwareId) {
        return res.status(400).json({ success: false, error: 'softwareId is required' });
      }
      const rollback = await KnowledgePipelineService.rollbackKnowledgeVersion({
        softwareId,
        userId: req.user?.id || 'admin',
        targetVersion
      });
      res.json({ success: true, rollback });
    } catch (err) {
      next(err);
    }
  }

  /**
   * List version history.
   */
  static async listVersions(req, res, next) {
    try {
      const { softwareId } = req.query;
      if (!softwareId) {
        return res.status(400).json({ success: false, error: 'softwareId query param is required' });
      }
      const versions = await KnowledgePipelineService.listVersions({ softwareId });
      res.json({ success: true, versions });
    } catch (err) {
      next(err);
    }
  }

  /**
   * List audit logs.
   */
  static async listAuditLogs(req, res, next) {
    try {
      const { softwareId, limit = 50 } = req.query;
      if (!softwareId) {
        return res.status(400).json({ success: false, error: 'softwareId query param is required' });
      }
      const logs = await KnowledgePipelineService.listAuditLogs({ softwareId, limit });
      res.json({ success: true, logs });
    } catch (err) {
      next(err);
    }
  }

  static async verifyAgentOwnership(agentId, userId) {
    if (!agentId || !userId) return null;
    const pool = getPool();
    const [rows] = await pool.query(
      "SELECT id, user_id FROM library_items WHERE id = ? AND content_type = 'AGENT' LIMIT 1",
      [agentId]
    );
    const agent = rows?.[0];
    if (!agent || agent.user_id !== userId) return null;
    return agent;
  }

  static async listAgentDocuments(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const { agentId } = req.params;
      const agent = await KnowledgeController.verifyAgentOwnership(agentId, userId);
      if (!agent) {
        return res.status(404).json({ success: false, error: 'Custom agent not found.' });
      }

      const pool = getPool();
      const [docs] = await pool.query(
        'SELECT id, software_id, document_name, document_type, file_size, status, created_at FROM knowledge_documents WHERE software_id = ? AND upload_user = ? ORDER BY created_at DESC',
        [agentId, userId]
      );
      return res.status(200).json({ success: true, documents: docs || [] });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to load agent knowledge documents.' });
    }
  }

  static async uploadAgentDocument(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const { agentId } = req.params;
      const agent = await KnowledgeController.verifyAgentOwnership(agentId, userId);
      if (!agent) {
        return res.status(404).json({ success: false, error: 'Custom agent not found.' });
      }

      const { fileName, content, documentType = 'txt' } = req.body || {};
      if (!fileName || typeof fileName !== 'string' || !content || typeof content !== 'string') {
        return res.status(400).json({ success: false, error: 'fileName and content are required.' });
      }

      DocumentSanitizer.validate(content, fileName);
      const sanitized = DocumentSanitizer.normalizeText(content);
      if (!sanitized || !sanitized.trim()) {
        return res.status(400).json({ success: false, error: 'Document content is empty after sanitization.' });
      }

      const docId = `kdoc_${crypto.randomUUID().slice(0, 12)}`;
      const chunks = KnowledgePipelineService.chunker.chunkDocument({
        id: docId,
        content: sanitized,
        title: fileName,
        filename: fileName,
        metadata: {
          source_reference: fileName.trim(),
          software_id: agentId
        }
      });
      if (!Array.isArray(chunks) || chunks.length === 0) {
        return res.status(400).json({ success: false, error: 'Document produced no indexable chunks.' });
      }

      const expectedDim = KnowledgePipelineService.embeddingService.expectedDim || 768;
      const embeddedChunks = [];
      try {
        for (let i = 0; i < chunks.length; i += 1) {
          const chunk = chunks[i];
          const chunkText = chunk.text || chunk.content || '';
          const vector = await KnowledgePipelineService.embeddingService.getEmbedding(chunkText);
          if (
            !Array.isArray(vector) ||
            vector.length === 0 ||
            vector.length !== expectedDim ||
            vector.some((v) => typeof v !== 'number' || !Number.isFinite(v))
          ) {
            throw new Error(`Invalid embedding vector dimensions or values (expected ${expectedDim}).`);
          }
          embeddedChunks.push({
            id: `${docId}_chk_${i}`,
            vector,
            metadata: {
              agent_id: agentId,
              user_id: userId,
              document_id: docId,
              chunk_id: `${docId}_chk_${i}`,
              chunk_index: i,
              tenant_id: userId,
              software_id: agentId,
              source: fileName.trim()
            }
          });
        }
      } catch (embedErr) {
        const pool = getPool();
        const fileSize = Buffer.byteLength(content, 'utf8');
        await pool.query(
          `INSERT INTO knowledge_documents (id, software_id, tenant_id, document_name, document_type, file_size, upload_user, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'FAILED')`,
          [docId, agentId, userId, fileName.trim(), String(documentType).slice(0, 32), fileSize, userId]
        ).catch(() => {});
        return res.status(502).json({
          success: false,
          error: 'Failed to generate embeddings for agent knowledge document.'
        });
      }

      const fileSize = Buffer.byteLength(content, 'utf8');
      const pool = getPool();

      await pool.query(
        `INSERT INTO knowledge_documents (id, software_id, tenant_id, document_name, document_type, file_size, upload_user, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'INDEXED')`,
        [docId, agentId, userId, fileName.trim(), String(documentType).slice(0, 32), fileSize, userId]
      );

      return res.status(201).json({
        success: true,
        document: {
          id: docId,
          agentId,
          documentName: fileName.trim(),
          documentType,
          fileSize,
          chunkCount: embeddedChunks.length,
          embeddingDim: expectedDim,
          status: 'INDEXED'
        }
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to upload agent knowledge document.' });
    }
  }

  static async deleteAgentDocument(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const { agentId, docId } = req.params;
      const agent = await KnowledgeController.verifyAgentOwnership(agentId, userId);
      if (!agent) {
        return res.status(404).json({ success: false, error: 'Custom agent not found.' });
      }

      const pool = getPool();
      const [result] = await pool.query(
        'DELETE FROM knowledge_documents WHERE id = ? AND software_id = ? AND upload_user = ?',
        [docId, agentId, userId]
      );
      if (!result || result.affectedRows === 0) {
        return res.status(404).json({ success: false, error: 'Knowledge document not found.' });
      }

      return res.status(200).json({ success: true, deletedId: docId });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to delete agent knowledge document.' });
    }
  }
}

