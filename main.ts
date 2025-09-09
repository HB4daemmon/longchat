// Deno 的标准 HTTP 服务器启动方式
Deno.serve(handleRequest);

console.log("Deno server listening on http://localhost:8000");

// handleRequest 函数作为 Deno.serve 的处理器，签名与原来兼容
async function handleRequest(request) {
  const url = new URL(request.url);
  // 处理CORS预检请求      
  if (request.method === 'OPTIONS') {
    return handleCORS();
  }
  // 路由处理
  if (url.pathname === '/v1/models' && request.method === 'GET') {
    return handleModels();
  } else if (url.pathname === '/v1/chat/completions' && request.method === 'POST') {
    return handleChatCompletions(request);
  } else {
    return new Response('Not Found', { status: 404 });
  }
}

// 处理CORS (无需改动)
function handleCORS() {
  return new Response(null, {
    status: 200,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Origin, X-Requested-With, Content-Type, Accept, Authorization',
    }
  });
}

// 设置CORS头 (无需改动)
function setCORSHeaders(response) {
  response.headers.set('Access-Control-Allow-Origin', '*');
  response.headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  response.headers.set('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');
  return response;
}

// 验证API密钥 (核心改动)
function validateApiKey(request) {
  const authHeader = request.headers.get('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return false;
  }
  const apiKey = authHeader.slice(7);
  // 从环境变量获取有效的API密钥，默认值为 sk-linuxdo
  // Deno 使用 Deno.env.get() 来获取环境变量
  const validApiKey = Deno.env.get('VALID_API_KEY') || 'sk-daemon';
  return apiKey === validApiKey;
}

// 处理 /v1/models 端点 (无需改动)
async function handleModels() {
  const modelsResponse = {
    "object": "list",
    "data": [
      {
        "id": "longcat-flash",
        "object": "model",
        "created": Math.floor(Date.now() / 1000),
        "owned_by": "longcat",
        "permission": [],
        "root": "longcat-flash",
        "parent": null
      }
    ]
  };
  const response = new Response(JSON.stringify(modelsResponse), {
    headers: { 'Content-Type': 'application/json' }
  });
  return setCORSHeaders(response);
}

// 将消息历史转换为上下文字符串 (无需改动)
function formatMessagesAsContext(messages) {
  if (!messages || messages.length === 0) {
    return '';
  }
  
  // 将所有消息组合成一个连续的对话上下文
  let context = '';
  for (const message of messages) {
    if (message.role === 'system') {
      context += `系统: ${message.content}\n\n`;
    } else if (message.role === 'user') {
      context += `用户: ${message.content}\n\n`;
    } else if (message.role === 'assistant') {
      context += `助手: ${message.content}\n\n`;
    }
  }
  
  // 获取最后一条用户消息作为当前问题
  const lastUserMessage = messages.filter(msg => msg.role === 'user').pop();
  if (lastUserMessage) {
    context += `请回答最后一个用户问题: ${lastUserMessage.content}`;
  }
  
  return context.trim();
}

// 处理 /v1/chat/completions 端点 (无需改动)
async function handleChatCompletions(request) {
  try {
    // 验证API密钥
    if (!validateApiKey(request)) {
      const errorResponse = new Response(JSON.stringify({
        error: {
          message: 'Invalid API key provided',
          type: 'authentication_error'
        }
      }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' }
      });
      return setCORSHeaders(errorResponse);
    }

    const body = await request.json();
    const { model, messages, stream, temperature, ...otherParams } = body;

    // 将消息历史转换为包含上下文的内容
    const contextualContent = formatMessagesAsContext(messages);

    // 构建long.chat格式的请求体
    const longChatPayload = {
      stream: stream || false,
      temperature: temperature || 0.7,
      content: contextualContent,
      messages: messages // 仍然传递原始消息，以防API支持
    };

    // 设置请求头
    const headers = {
      'accept': stream ? 'text/event-stream,application/json' : 'application/json',
      'content-type': 'application/json',
      'origin': 'https://longcat.chat',
      'referer': 'https://longcat.chat/t'
    };

    // 向long.chat发送请求
    const longChatResponse = await fetch('https://longcat.chat/api/v1/chat-completion-oversea', {
      method: 'POST',
      headers: headers,
      body: JSON.stringify(longChatPayload)
    });

    if (stream) {
      // 流式响应处理
      const { readable, writable } = new TransformStream();
      // 异步处理流数据转换
      processStreamResponse(longChatResponse, writable);
      const response = new Response(readable, {
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive'
        }
      });
      return setCORSHeaders(response);
    } else {
      // 非流式响应 - 读取完整的流数据并提取最终内容
      const reader = longChatResponse.body.getReader();
      const decoder = new TextDecoder();
      let fullContent = '';
      let tokenInfo = null;
      
      try {
        let buffer = '';
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';
          
          for (const line of lines) {
            if (line.trim() && line.startsWith('data:')) {
              try {
                const dataStr = line.slice(5).trim();
                if (dataStr === '[DONE]') continue;
                
                const longcatData = JSON.parse(dataStr);
                
                // 获取完整内容（最新的完整内容）
                if (longcatData.content) {
                  fullContent = longcatData.content;
                }
                
                // 获取token信息
                if (longcatData.tokenInfo) {
                  tokenInfo = longcatData.tokenInfo;
                }
              } catch (e) {
                // 忽略解析错误
                continue;
              }
            }
          }
        }
        
        // 处理缓冲区中剩余的数据
        if (buffer.trim() && buffer.startsWith('data:')) {
          try {
            const dataStr = buffer.slice(5).trim();
            if (dataStr !== '[DONE]') {
              const longcatData = JSON.parse(dataStr);
              if (longcatData.content) {
                fullContent = longcatData.content;
              }
              if (longcatData.tokenInfo) {
                tokenInfo = longcatData.tokenInfo;
              }
            }
          } catch (e) {
            // 忽略解析错误
          }
        }
        
      } catch (error) {
        console.error('读取非流式响应错误:', error);
        throw error;
      }
      
      // 转换为OpenAI格式 - 只包含标准字段
      const openaiResponse = {
        id: `chatcmpl-${Date.now()}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: "longcat-flash",
        choices: [{
          index: 0,
          message: {
            role: "assistant",
            content: fullContent
          },
          finish_reason: "stop"
        }],
        usage: {
          prompt_tokens: tokenInfo?.promptTokens || 0,
          completion_tokens: tokenInfo?.completionTokens || 0,
          total_tokens: tokenInfo?.totalTokens || 0
        }
      };
      
      const response = new Response(JSON.stringify(openaiResponse), {
        headers: { 'Content-Type': 'application/json' }
      });
      return setCORSHeaders(response);
    }
  } catch (error) {
    console.error('API转发错误:', error.message);
    const errorResponse = new Response(JSON.stringify({
      error: {
        message: error.message,
        type: "api_error"
      }
    }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' }
    });
    return setCORSHeaders(errorResponse);
  }
}

// 处理流式响应转换 (无需改动)
async function processStreamResponse(longChatResponse, writable) {
  const writer = writable.getWriter();
  const reader = longChatResponse.body.getReader();
  const decoder = new TextDecoder();
  
  try {
    let buffer = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      
      // 保留最后一行（可能不完整）
      buffer = lines.pop() || '';
      
      for (const line of lines) {
        if (line.trim() && line.startsWith('data:')) {
          try {
            const dataStr = line.slice(5).trim();
            
            // 处理 [DONE] 信号
            if (dataStr === '[DONE]') {
              await writer.write(new TextEncoder().encode('data: [DONE]\n\n'));
              continue;
            }
            
            // 解析 longcat.chat 的数据格式
            const longcatData = JSON.parse(dataStr);
            
            // 只有当有实际内容时才发送
            const deltaContent = longcatData.choices?.[0]?.delta?.content || '';
            if (deltaContent || longcatData.choices?.[0]?.finishReason) {
              // 转换为 OpenAI 流式格式 - 只包含标准字段
              const openaiChunk = {
                id: `chatcmpl-${Date.now()}`,
                object: "chat.completion.chunk",
                created: Math.floor(Date.now() / 1000),
                model: "longcat-flash",
                choices: [{
                  index: 0,
                  delta: {
                    content: deltaContent
                  },
                  finish_reason: longcatData.choices?.[0]?.finishReason || null
                }]
              };
              
              await writer.write(new TextEncoder().encode(`data: ${JSON.stringify(openaiChunk)}\n\n`));
            }
            
            // 如果是最后一个块，发送 [DONE]
            if (longcatData.lastOne) {
              await writer.write(new TextEncoder().encode('data: [DONE]\n\n'));
            }
            
          } catch (e) {
            console.error('解析流数据错误:', e);
            continue;
          }
        }
      }
    }
    
    // 处理缓冲区中剩余的数据
    if (buffer.trim() && buffer.startsWith('data:')) {
      try {
        const dataStr = buffer.slice(5).trim();
        if (dataStr !== '[DONE]') {
          const longcatData = JSON.parse(dataStr);
          const deltaContent = longcatData.choices?.[0]?.delta?.content || '';
          if (deltaContent || longcatData.choices?.[0]?.finishReason) {
            const openaiChunk = {
              id: `chatcmpl-${Date.now()}`,
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: "longcat-flash",
              choices: [{
                index: 0,
                delta: {
                  content: deltaContent
                },
                finish_reason: longcatData.choices?.[0]?.finishReason || null
              }]
            };
            await writer.write(new TextEncoder().encode(`data: ${JSON.stringify(openaiChunk)}\n\n`));
          }
        }
      } catch (e) {
        console.error('处理缓冲区数据错误:', e);
      } 
    }
    
  } catch (error) {
    console.error('流处理错误:', error);
  } finally {
    await writer.close();
  }
}
