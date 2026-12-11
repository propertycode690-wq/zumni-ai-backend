import test from 'node:test';
import assert from 'node:assert/strict';
import { KnowledgeController } from '../ai/knowledge-management/knowledgeController.js';
import { KnowledgePipelineService } from '../ai/knowledge-management/knowledgePipelineService.js';
import { getPool } from '../db/pool.js';

function createRes() {
  return {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(p) { this.body = p; return this; }
  };
}

test('KnowledgeController agent knowledge upload, list, delete, and ownership isolation', async () => {
  const pool = getPool();
  const origQuery = pool.query.bind(pool);
  const origEmbed = KnowledgePipelineService.embeddingService.getEmbedding.bind(KnowledgePipelineService.embeddingService);
  const expectedDim = KnowledgePipelineService.embeddingService.expectedDim || 768;
  KnowledgePipelineService.embeddingService.getEmbedding = async () => Array.from({ length: expectedDim }, () => 0.1);
  const docs = new Map();

  pool.query = async (sql, params = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.startsWith('SELECT id, user_id FROM library_items')) {
      if (params[0] === 'agent_1') return [[{ id: 'agent_1', user_id: 'usr_owner' }], []];
      return [[], []];
    }
    if (s.startsWith('INSERT INTO knowledge_documents')) {
      const [id, software_id, tenant_id, document_name, document_type, file_size, upload_user] = params;
      docs.set(id, { id, software_id, tenant_id, document_name, document_type, file_size, upload_user, status: 'INDEXED' });
      return [{ affectedRows: 1 }, []];
    }
    if (s.startsWith('SELECT id, software_id, document_name')) {
      return [[...docs.values()].filter((d) => d.software_id === params[0] && d.upload_user === params[1]), []];
    }
    if (s.startsWith('DELETE FROM knowledge_documents WHERE id = ?')) {
      const d = docs.get(params[0]);
      if (d && d.software_id === params[1] && d.upload_user === params[2]) {
        docs.delete(params[0]);
        return [{ affectedRows: 1 }, []];
      }
      return [{ affectedRows: 0 }, []];
    }
    return [[], []];
  };

  try {
    // 1. Cross-user upload rejected with 404
    const res404 = createRes();
    await KnowledgeController.uploadAgentDocument({
      user: { id: 'usr_other' },
      params: { agentId: 'agent_1' },
      body: { fileName: 'guide.txt', content: 'Hello world' }
    }, res404);
    assert.equal(res404.statusCode, 404);

    // 2. Owner upload succeeds
    const res201 = createRes();
    await KnowledgeController.uploadAgentDocument({
      user: { id: 'usr_owner' },
      params: { agentId: 'agent_1' },
      body: { fileName: 'guide.txt', content: 'This is a comprehensive onboarding guide for the custom agent knowledge base with enough content to chunk.' }
    }, res201);
    assert.equal(res201.statusCode, 201);
    const docId = res201.body.document.id;

    // 3. Owner list succeeds
    const resList = createRes();
    await KnowledgeController.listAgentDocuments({
      user: { id: 'usr_owner' },
      params: { agentId: 'agent_1' }
    }, resList);
    assert.equal(resList.statusCode, 200);
    assert.equal(resList.body.documents.length, 1);

    // 4. Owner delete succeeds
    const resDel = createRes();
    await KnowledgeController.deleteAgentDocument({
      user: { id: 'usr_owner' },
      params: { agentId: 'agent_1', docId }
    }, resDel);
    assert.equal(resDel.statusCode, 200);
    assert.equal(resDel.body.deletedId, docId);

    // 5. Invalid vector dimensions or provider failure marks FAILED and returns 502
    KnowledgePipelineService.embeddingService.getEmbedding = async () => [0.1, Number.NaN];
    const resBadVec = createRes();
    await KnowledgeController.uploadAgentDocument({
      user: { id: 'usr_owner' },
      params: { agentId: 'agent_1' },
      body: { fileName: 'bad.txt', content: 'This is a comprehensive onboarding guide for the custom agent knowledge base with enough content to chunk properly.' }
    }, resBadVec);
    assert.equal(resBadVec.statusCode, 502);

    KnowledgePipelineService.embeddingService.getEmbedding = async () => { throw new Error('Ollama offline'); };
    const resDown = createRes();
    await KnowledgeController.uploadAgentDocument({
      user: { id: 'usr_owner' },
      params: { agentId: 'agent_1' },
      body: { fileName: 'down.txt', content: 'This is a comprehensive onboarding guide for the custom agent knowledge base with enough content to chunk properly.' }
    }, resDown);
    assert.equal(resDown.statusCode, 502);
  } finally {
    KnowledgePipelineService.embeddingService.getEmbedding = origEmbed;
    pool.query = origQuery;
  }
});
