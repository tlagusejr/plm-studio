// Swagger UI 배포본의 같은 이름 파일을 대신한다. 명세는 docs의 계약 파일을 빌드 때 그대로 복사한 것이다.
window.onload = function () {
  window.ui = SwaggerUIBundle({
    urls: [
      { name: 'PMS (docs/openapi.yaml)', url: 'pms.yaml' },
      { name: 'PDM (docs/pdm/openapi.yaml)', url: 'pdm.yaml' },
    ],
    dom_id: '#swagger-ui',
    deepLinking: true,
    presets: [SwaggerUIBundle.presets.apis, SwaggerUIStandalonePreset],
    plugins: [SwaggerUIBundle.plugins.DownloadUrl],
    layout: 'StandaloneLayout',
    docExpansion: 'list',
    tryItOutEnabled: true,
    // Authorize에 넣은 X-Demo-User를 새로고침 뒤에도 유지한다.
    persistAuthorization: true,
    // 명세를 외부 검사 서비스(validator.swagger.io)로 보내지 않는다.
    validatorUrl: null,
  });
};
