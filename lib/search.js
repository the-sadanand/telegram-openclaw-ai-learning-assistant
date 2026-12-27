/**
 * Web search integration.
 * Google News RSS is the first fallback-friendly source, followed by DuckDuckGo.
 */

import axios from 'axios';
import * as cheerio from 'cheerio';

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (compatible; OpenClawLearningAssistant/1.0)',
};

function parseGoogleNewsRss(xml, limit) {
  const $ = cheerio.load(xml, { xmlMode: true });
  const results = [];
  $('item').slice(0, limit).each((_, el) => {
    const item = $(el);
    const title = item.find('title').first().text().trim();
    const url = item.find('link').first().text().trim();
    const snippet = item.find('description').first().text().replace(/<[^>]*>/g, ' ').trim();
    if (title && url) results.push({ title, url, snippet });
  });
  return results;
}

export async function webSearch(query, limit = 5) {
  // Google News RSS often remains usable when DuckDuckGo HTML is rate-limited
  // or unreachable from a cloud host.
  try {
    const response = await axios.get('https://news.google.com/rss/search', {
      params: { q: query, hl: 'en-IN', gl: 'IN', ceid: 'IN:en' },
      headers: HEADERS,
      timeout: 12000,
      responseType: 'text',
    });
    const results = parseGoogleNewsRss(response.data, limit);
    if (results.length) return results;
    console.warn('Google News RSS returned no results for:', query);
  } catch (error) {
    console.warn('Google News RSS search failed:', error.message);
  }

  try {
    const response = await axios.get('https://html.duckduckgo.com/html/', {
      params: { q: query },
      headers: HEADERS,
      timeout: 12000,
    });

    const $ = cheerio.load(response.data);
    const results = [];

    $('.result').slice(0, limit).each((_, el) => {
      const link = $(el).find('.result__a').first();
      let url = link.attr('href');
      if (url?.startsWith('//')) url = 'https:' + url;
      if (url?.startsWith('/')) url = 'https://html.duckduckgo.com' + url;
      const title = link.text().trim();
      const snippet = $(el).find('.result__snippet').first().text().trim();

      if (url && title) results.push({ title, url, snippet });
    });

    if (results.length) return results;
  } catch (error) {
    console.warn('DuckDuckGo HTML search failed:', error.message);
  }

  try {
    const response = await axios.get('https://api.duckduckgo.com/', {
      params: {
        q: query,
        format: 'json',
        no_redirect: 1,
        t: 'openclaw',
      },
      headers: HEADERS,
      timeout: 12000,
    });

    const results = [];
    for (const result of response.data?.Results?.slice(0, limit) || []) {
      if (result.Text && result.FirstURL) {
        results.push({
          title: result.Text,
          url: result.FirstURL,
          snippet: result.Result,
        });
      }
    }

    return results;
  } catch (error) {
    console.error('❌ All web search providers failed:', error.message);
    throw new Error('All web search providers failed: ' + error.message);
  }
}

export async function fetchContent(url) {
  try {
    const response = await axios.get(url, {
      timeout: 10000,
      maxContentLength: 2 * 1024 * 1024,
      headers: HEADERS,
    });

    const $ = cheerio.load(response.data);
    return $('body').text().replace(/\\s+/g, ' ').trim().substring(0, 10000);
  } catch (error) {
    console.error('❌ Fetch failed for ' + url + ':', error.message);
    throw error;
  }
}
