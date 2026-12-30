/**
 * This Source Code Form is subject to the terms of the Mozilla Public License,
 * v. 2.0. If a copy of the MPL was not distributed with this file, You can
 * obtain one at http://mozilla.org/MPL/2.0/. OpenMRS is also distributed under
 * the terms of the Healthcare Disclaimer located at http://openmrs.org/license.
 *
 * Copyright (C) OpenMRS Inc. OpenMRS is a registered trademark and the OpenMRS
 * graphic logo is a trademark of OpenMRS Inc.
 */
package org.openmrs.api.context;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.PropertyValue;
import org.springframework.beans.factory.FactoryBean;
import org.springframework.beans.factory.config.BeanDefinition;
import org.springframework.beans.factory.config.BeanDefinitionHolder;
import org.springframework.beans.factory.config.BeanFactoryPostProcessor;
import org.springframework.beans.factory.config.BeanReference;
import org.springframework.beans.factory.config.ConfigurableListableBeanFactory;
import org.springframework.transaction.interceptor.TransactionProxyFactoryBean;
import org.springframework.util.ClassUtils;

/**
 * Declares the type of the services that core and modules define with
 * {@link TransactionProxyFactoryBean}.
 * <p>
 * Such a factory does not know its type until it is initialized. Without the declaration, each
 * lookup by type (for instance each autowired field) initializes every service to ask for it. While
 * the services depend on each other this fails, is discarded and starts again with the next lookup,
 * which takes most of the startup time when there are many modules.
 */
public class ServiceTypeDeclarer implements BeanFactoryPostProcessor {

	private static final Logger log = LoggerFactory.getLogger(ServiceTypeDeclarer.class);

	@Override
	public void postProcessBeanFactory(ConfigurableListableBeanFactory beanFactory) {
		int declared = 0;
		int unknown = 0;
		for (String name : beanFactory.getBeanDefinitionNames()) {
			BeanDefinition definition = beanFactory.getBeanDefinition(name);
			if (!TransactionProxyFactoryBean.class.getName().equals(definition.getBeanClassName())
			        || definition.hasAttribute(FactoryBean.OBJECT_TYPE_ATTRIBUTE)) {
				continue;
			}
			Class<?> type = null;
			try {
				type = getServiceType(definition, beanFactory);
			}
			catch (ClassNotFoundException | LinkageError | IllegalArgumentException e) {
				log.debug("The type of service {} will be known when it is initialized", name, e);
			}
			if (type == null) {
				unknown++;
			} else {
				definition.setAttribute(FactoryBean.OBJECT_TYPE_ATTRIBUTE, type);
				declared++;
			}
		}
		log.warn("Declared the type of {} services, {} unknown", declared, unknown);
	}

	/**
	 * @return the type of the proxy that the factory will create: all the interfaces of the target, or
	 *         null if it is configured in another way
	 */
	private Class<?> getServiceType(BeanDefinition definition, ConfigurableListableBeanFactory beanFactory)
	        throws ClassNotFoundException {
		if (definition.getPropertyValues().contains("proxyInterfaces")
		        || definition.getPropertyValues().contains("proxyTargetClass")
		        || definition.getPropertyValues().contains("optimize")) {
			return null;
		}
		BeanDefinition target = getTarget(definition.getPropertyValues().getPropertyValue("target"), beanFactory);
		if (target == null || target.getBeanClassName() == null || target.getFactoryMethodName() != null) {
			return null;
		}
		ClassLoader classLoader = beanFactory.getBeanClassLoader();
		Class<?> targetClass = ClassUtils.forName(target.getBeanClassName(), classLoader);
		if (FactoryBean.class.isAssignableFrom(targetClass)) {
			return null;
		}
		Class<?>[] interfaces = ClassUtils.getAllInterfacesForClass(targetClass, classLoader);
		if (interfaces.length == 0) {
			return null;
		}
		return interfaces.length == 1 ? interfaces[0] : ClassUtils.createCompositeInterface(interfaces, classLoader);
	}

	private BeanDefinition getTarget(PropertyValue property, ConfigurableListableBeanFactory beanFactory) {
		Object value = property == null ? null : property.getValue();
		if (value instanceof BeanDefinitionHolder) {
			return ((BeanDefinitionHolder) value).getBeanDefinition();
		}
		if (value instanceof BeanReference) {
			String name = ((BeanReference) value).getBeanName();
			return beanFactory.containsBeanDefinition(name) ? beanFactory.getMergedBeanDefinition(name) : null;
		}
		return null;
	}
}
