# 访谈工作台 · 带来源的结论复核 —— 一键启动镜像
# 仅依赖 Python 3 标准库，无需 pip 安装任何包。
FROM python:3.12-slim

WORKDIR /app

# 服务端与前端发布版（无构建步骤）
COPY lab.py ./
COPY dist ./dist

# 审阅台账持久化目录（容器内；可通过 compose 挂载到宿主机）
RUN mkdir -p /app/data
ENV LAB_HOST=0.0.0.0 \
    LAB_PORT=8000 \
    LAB_DATA_DIR=/app/data

EXPOSE 8000

# 容器内健康检查：首页可访问即健康（python 标准库，无需 curl）
HEALTHCHECK --interval=10s --timeout=4s --start-period=3s --retries=3 \
  CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8000/', timeout=3).status==200 else 1)"

# 与本地直跑一致的入口：python lab.py dist
CMD ["python", "lab.py", "dist"]
