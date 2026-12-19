<template>
  <div id="app">
    <el-config-provider :locale="zhCn"><router-view /></el-config-provider>

    <!-- 全局组件 -->
    <ToastNotification ref="toastRef" />
  </div>
</template>

<script setup>
import zhCn from 'element-plus/es/locale/lang/zh-cn.mjs'
import { onMounted, ref } from 'vue'
import { useAuthStore } from '@/stores/auth'
import { useThemeStore } from '@/stores/theme'
import ToastNotification from '@/components/common/ToastNotification.vue'

const authStore = useAuthStore()
const themeStore = useThemeStore()
const toastRef = ref()

onMounted(() => {
  // 初始化主题
  themeStore.initTheme()

  // 监听系统主题变化
  themeStore.watchSystemTheme()

  // 检查本地存储的认证状态
  authStore.checkAuth()

  // 加载OEM设置（包括网站图标）
  authStore.loadOemSettings()
})
</script>

<style scoped>
#app {
  min-height: 100vh;
}
</style>
