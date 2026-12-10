-- Migration 023: Admin AI Tools Catalog (TASK-019)
CREATE TABLE IF NOT EXISTS admin_ai_tools (
  id VARCHAR(64) PRIMARY KEY,
  name VARCHAR(160) NOT NULL,
  category VARCHAR(64) NOT NULL,
  format VARCHAR(64) NOT NULL,
  description TEXT NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'ACTIVE',
  sort_order INT NOT NULL DEFAULT 0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_admin_ai_tools_status (status),
  INDEX idx_admin_ai_tools_sort (sort_order)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO admin_ai_tools (id, name, category, format, description, status, sort_order) VALUES
('tool_1', 'Long-Form Blog Outline Generator', 'Writing', 'BLOG_OUTLINE', 'Generates structured 4-phase article outlines with hooks, subheadings, and key takeaways.', 'ACTIVE', 1),
('tool_2', 'High-Converting Email Newsletter', 'Marketing', 'EMAIL_NEWSLETTER', 'Drafts persuasive product announcement and editorial emails with subject line options.', 'ACTIVE', 2),
('tool_3', 'Viral Social Media Caption & Hooks', 'Social', 'SOCIAL_CAPTION', 'Produces engagement-optimized captions with hashtag recommendations and call to action.', 'ACTIVE', 3),
('tool_4', 'B2B Product Ad Copy Matrix', 'Business', 'PRODUCT_AD', 'Generates multi-variant headlines and primary copy for paid social & search ads.', 'ACTIVE', 4),
('tool_5', 'YouTube Retention Video Script', 'Creative', 'VIDEO_SCRIPT', 'Hooks, narrative arcs, visual cue suggestions, and mid-roll transitions.', 'ACTIVE', 5),
('tool_6', 'SEO Semantic Content Brief & FAQ', 'SEO', 'ARTICLE_SECTION', 'Synthesizes topical authority keyword sections and people-also-ask responses.', 'ACTIVE', 6);
