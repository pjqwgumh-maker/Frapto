// SPDX-License-Identifier: Apache-2.0
// Stands in for packages that Ink loads only for development (react-devtools-core). The bundle never reaches them: the
// vite config removes the branches that import them. This is the safety net if one is missed.
export default {};
